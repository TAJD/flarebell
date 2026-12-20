import type { ErrorInfo } from "@flarebell/shared";
import type { NotificationMessage } from "../incident-types";
import type { Email } from "./email";

const STACK_LINES = 5;
const SUBJECT_MAX = 200;

type Content = Omit<Email, "to">;

export interface CappedAlert {
	title: string;
	service: string;
	transition: string;
	alerts: number;
}

const formatTime = (sec: number) =>
	`${new Date(sec * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC`;

const formatCount = (n: number, noun: string) =>
	`${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const LATE_SEC = 5 * 60;

const INK = "#43271c";

interface Header {
	heading: string;
	sub?: string;
	resolved?: boolean;
}

interface Block {
	text: string;
	pre?: boolean;
}

function toContent(
	subject: string,
	paragraphs: string[],
	header: Header,
	blocks: Block[],
	link?: { label: string; textLabel?: string; url: string }
): Content {
	const band = header.resolved ? "#eee5d8" : "#f4d320";
	const headingColor = header.resolved ? INK : "#c4122f";
	const body = blocks.map(({ text, pre }) =>
		pre
			? `<pre style="margin:0 0 16px;padding:12px;background:#fdf4bd;font-family:Consolas,Menlo,monospace;font-size:14px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(text)}</pre>`
			: `<p style="margin:0 0 16px;font-size:16px;line-height:1.5;white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(text)}</p>`
	);
	if (link) {
		const url = escapeHtml(link.url);
		body.push(
			`<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr><td bgcolor="#c4122f" height="44" style="background:#c4122f;height:44px"><a href="${url}" style="display:block;padding:0 24px;line-height:44px;color:#ffffff;font-weight:bold;font-size:16px;text-decoration:none">${link.label}</a></td></tr></table>`,
			`<p style="margin:0;font-size:16px;line-height:1.5;overflow-wrap:anywhere"><a href="${url}" style="color:${INK}">${url}</a></p>`
		);
	}
	const sub = header.sub
		? `<p style="margin:8px 0 0;font-size:16px;line-height:1.5;font-weight:bold;color:${INK};overflow-wrap:anywhere">${escapeHtml(header.sub)}</p>`
		: "";
	const text = link ? [...paragraphs, `${link.textLabel ?? link.label}: ${link.url}`] : paragraphs;
	return {
		subject: `[flarebell] ${subject}`.replace(/\s+/g, " ").slice(0, SUBJECT_MAX),
		text: `${text.join("\n\n")}\n`,
		html: `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;font-family:Arial,sans-serif;color:${INK}"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px">
<tr><td align="left" bgcolor="${band}" style="background:${band};padding:24px 16px;font-family:Arial,sans-serif"><h1 style="margin:0;font-family:'Arial Black',Arial,sans-serif;font-weight:900;font-size:24px;line-height:1.25;color:${headingColor};overflow-wrap:anywhere">${escapeHtml(header.heading)}</h1>${sub}</td></tr>
<tr><td align="left" style="padding:24px 16px;font-family:Arial,sans-serif;color:${INK}">
${body.join("\n")}
</td></tr>
</table>
</td></tr></table>`,
	};
}

interface StackFormat {
	detect: RegExp;
	frames: (lines: string[]) => string[];
	newestLast?: boolean;
}

const matching = (re: RegExp) => (lines: string[]) => lines.filter((line) => re.test(line));

const RUST_FRAME = /^\s*\d+: \S/;
const GO_LOCATION = /^\s+(\S+\.go:\d+)/;
const RUBY_FRAME = /^\s*(?:from )?(\S+:\d+:in [`'][^']*')/;
const PYTHON_FRAME = /^\s*File "[^"]*", line \d+/;

const STACK_FORMATS: StackFormat[] = [
	{
		detect: /^\s*at \S+\.rs:\d+/,
		frames: (lines) =>
			lines.flatMap((line, i) => {
				if (!RUST_FRAME.test(line)) return [];
				const at = /^\s*at (\S.*)/.exec(lines[i + 1] ?? "")?.[1];
				if (at?.startsWith("/rustc/")) return [];
				return [at ? `${line.trim()} at ${at}` : line];
			}),
	},
	{ detect: /^\s*at /, frames: matching(/^\s*at /) },
	{
		detect: PYTHON_FRAME,
		newestLast: true,
		frames: (lines) => {
			const start = lines.map((line) => line.startsWith("Traceback (")).lastIndexOf(true);
			return lines.slice(start + 1).filter((line) => PYTHON_FRAME.test(line));
		},
	},
	{
		detect: RUBY_FRAME,
		frames: (lines) => lines.flatMap((line) => RUBY_FRAME.exec(line)?.[1] ?? []),
	},
	{
		detect: GO_LOCATION,
		frames: (lines) =>
			lines.flatMap((line, i) => {
				const location = GO_LOCATION.exec(line)?.[1];
				const fn = lines[i - 1];
				const skipped = /^(goroutine |panic\(|runtime\/debug\.Stack)/.test(fn ?? "");
				return location && fn && /^\S/.test(fn) && !skipped ? [`${fn} ${location}`] : [];
			}),
	},
	{
		detect: /^#\d+ \S+\(\d+\): /,
		frames: matching(/^\s*#\d+ (?!\{main\})\S/),
	},
	{
		detect: /^\s*(\([^)]*\) )?\S+:\d+: /,
		frames: matching(/^\s*(\([^)]*\) )?\S+:\d+: /),
	},
];

function formatError({ name, message, stack }: ErrorInfo): string {
	const lines = (stack ?? "").split("\n");
	const format = STACK_FORMATS.find(({ detect }) => lines.some((line) => detect.test(line)));
	const all = format?.frames(lines) ?? [];
	const picked = format?.newestLast ? all.slice(-STACK_LINES) : all.slice(0, STACK_LINES);
	return [`${name}: ${message}`, ...picked.map((line) => `  ${line.trim()}`)].join("\n");
}

export function renderAlert(message: NotificationMessage, publicUrl: string): Content {
	const { transition, incident } = message;
	const errors = formatCount(incident.count, "error");
	const since = formatTime(incident.since);
	const service =
		incident.environment === "production"
			? incident.serviceName
			: `${incident.serviceName} (${incident.environment})`;
	const title = `${service}: ${incident.title}`;
	const prefix = {
		open: "",
		still_firing: `still firing, ×${incident.count.toLocaleString("en-US")}: `,
		resolved: "resolved: ",
		regressed: "regressed: ",
	}[transition];
	const last = formatTime(incident.lastSeenAt);
	const late =
		message.at - incident.lastSeenAt > LATE_SEC
			? `${errors} ${since === last ? `at ${since}` : `between ${since} and ${last}`}, received late.`
			: undefined;
	const summary = {
		open: late ?? `${errors} since ${since}.`,
		still_firing: `Still firing: ${errors} since ${since}.`,
		resolved: `Resolved: ${errors} between ${since} and ${last}, none since.`,
		regressed: `This was resolved and is failing again: ${late ?? `${errors} since ${since}.`}`,
	}[transition];
	const version = incident.firstSeenVersion;
	const versionName = version?.tag ? `${version.tag} (${version.id})` : version?.id;
	const firstSeen = `First seen ${formatTime(incident.firstSeenAt)}${
		versionName ? ` on version ${versionName}` : ""
	}.`;

	const error =
		incident.error && transition !== "resolved" ? formatError(incident.error) : undefined;
	const sub = {
		open: `New alert in ${service}`,
		still_firing: `Still failing in ${service}`,
		regressed: `Back again in ${service}`,
		resolved: `Resolved in ${service}`,
	}[transition];

	return toContent(
		`${prefix}${title}`,
		[title, `${summary}\n${firstSeen}`, ...(error ? [error] : [])],
		{ heading: incident.title, sub, resolved: transition === "resolved" },
		[{ text: `${summary}\n${firstSeen}` }, ...(error ? [{ text: error, pre: true }] : [])],
		{
			label: "See the alert",
			textLabel: "Details",
			url: new URL(`/admin/alerts/${incident.id}`, publicUrl).href,
		}
	);
}

export function renderSummary(capped: CappedAlert[]): Content {
	const total = capped.reduce((sum, { alerts }) => sum + alerts, 0);
	const lines = capped.map(({ service, title, transition, alerts }) => {
		const times = alerts > 1 ? ` ×${alerts}` : "";
		return `- ${service}: ${title} (${transition.replaceAll("_", " ")}${times})`;
	});
	const paragraphs = [
		`You reached your hourly email limit. This email replaces ${formatCount(total, "alert")}:`,
		lines.join("\n"),
	];
	return toContent(
		`${formatCount(total, "more alert")} over your hourly limit`,
		paragraphs,
		{ heading: "Over your hourly limit" },
		paragraphs.map((text) => ({ text }))
	);
}

export function renderConfirmation(team: string, url: string): Content {
	const paragraphs = [
		`You've been added to ${team} on Flarebell. Once you confirm, you'll get an email when one of the team's services starts failing.`,
		"The link works for 7 days. If you weren't expecting this, ignore this email and you won't get any alerts.",
	];
	return toContent(
		`confirm alerts for ${team}`,
		paragraphs,
		{ heading: "Confirm your alerts" },
		paragraphs.map((text) => ({ text })),
		{ label: "Confirm", url }
	);
}

export function renderTest(app: string, url: string): Content {
	const paragraphs = [
		`This is a test from Flarebell. Nothing is wrong with ${app}.`,
		"If you can read this, alert emails can reach you. Real alerts will come from this address.",
	];
	return toContent(
		`Test alert for ${app}`,
		paragraphs,
		{ heading: "Test alert", sub: app },
		paragraphs.map((text) => ({ text })),
		{ label: "See the app", textLabel: "The app's page", url }
	);
}

export function renderSelfError(where: string, error: ErrorInfo): Content {
	const intro = `Flarebell itself failed in ${where}. Alerts may be late or missing.`;
	const stack = formatError(error);
	return toContent(
		`internal error in ${where}: ${error.name}`,
		[intro, stack],
		{ heading: "Flarebell hit an error" },
		[{ text: intro }, { text: stack, pre: true }]
	);
}
