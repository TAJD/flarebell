import { type ErrorInfo, messageMayBeCut } from "@flarebell/shared";
import { afterWords } from "../admin/rule-words";
import type { IncidentState } from "../db/schema";
import type { NewInVersion, NotificationMessage } from "../incident-types";
import { conjunction, nameList } from "../name-list";
import { actorName } from "../services/context";
import type { Email } from "./email";
import type { Problem } from "./problems";

const STACK_LINES = 5;
const SUBJECT_MAX = 200;

export type Content = Omit<Email, "to">;

export interface CappedAlert {
	id: string;
	title: string;
	service: string;
	environment: string;
	state: IncidentState;
	count: number;
	last_seen_at: number;
	failing: boolean;
	team: string;
	team_id: string;
}

export interface Team {
	id: string;
	name: string;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const formatTime = (sec: number) => {
	const at = new Date(sec * 1000);
	const day = `${at.getUTCDate()} ${MONTHS[at.getUTCMonth()]} ${at.getUTCFullYear()}`;
	return `${at.toISOString().slice(11, 16)} UTC on ${day}`;
};

const MESSAGE_MAX = 200;

const oneLine = (message: string) => {
	const line = message.replace(/\s+/g, " ").trim();
	return line.length > MESSAGE_MAX ? `${line.slice(0, MESSAGE_MAX - 1)}…` : line;
};

const formatSpan = (from: number, to: number) => {
	const [start, end] = [formatTime(from), formatTime(to)];
	if (start === end) return `at ${start}`;
	const [time, day] = start.split(" UTC on ");
	return `between ${end.endsWith(` on ${day}`) ? time : start} and ${end}`;
};

const appName = (name: string, environment: string) =>
	environment === "production" ? name : `${name} (${environment})`;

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

type Block =
	| { text: string; strong?: boolean }
	| { pre: string }
	| { button: string; url: string }
	| { why: string; url: string }
	| { alerts: { title: string; detail: string; url: string }[] };

const CHANGE_WHO = "Change who gets these alerts";

/** The link only opens a page: mail scanners follow links, so it must never change anything itself. */
function whyBlock(teams: Team[], publicUrl: string): Block {
	const [{ id, name }] = teams;
	const on =
		teams.length === 1
			? `on ${name}${/\bteam$/i.test(name) ? "" : " team"} in Flarebell`
			: `on these teams in Flarebell: ${conjunction.format(teams.map((team) => team.name))}`;
	const path = teams.length === 1 ? `/admin/team/${encodeURIComponent(id)}` : "/admin/team";
	return { why: `You got this because you're ${on}.`, url: new URL(path, publicUrl).href };
}

const teamsOf = (alerts: CappedAlert[]): Team[] =>
	[...new Map(alerts.map((alert) => [alert.team_id, alert.team]))]
		.map(([id, name]) => ({ id, name }))
		.sort((a, b) => a.name.localeCompare(b.name));

const paragraph = (text: string, size = "font-size:16px;line-height:1.5") =>
	`<p style="margin:0 0 16px;${size};white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(text)}</p>`;

function blockHtml(block: Block): string {
	if ("pre" in block) {
		return `<pre style="margin:0 0 16px;padding:12px;background:#fdf4bd;font-family:Consolas,Menlo,monospace;font-size:14px;line-height:1.4;white-space:pre-wrap;overflow-wrap:anywhere;word-break:break-word">${escapeHtml(block.pre)}</pre>`;
	}
	if ("button" in block) {
		return `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr><td bgcolor="#c4122f" height="44" style="background:#c4122f;height:44px"><a href="${escapeHtml(block.url)}" style="display:block;padding:0 24px;line-height:44px;color:#ffffff;font-weight:bold;font-size:16px;text-decoration:none">${block.button}</a></td></tr></table>`;
	}
	if ("why" in block) {
		return `<p style="margin:0;font-size:14px;line-height:1.5;overflow-wrap:anywhere">${escapeHtml(block.why)} <a href="${escapeHtml(block.url)}" style="color:${INK}">${CHANGE_WHO}</a>.</p>`;
	}
	if ("alerts" in block) {
		const items = block.alerts.map(
			({ title, detail, url }) =>
				`<li style="margin:0 0 12px;font-size:16px;line-height:1.5;overflow-wrap:anywhere"><a href="${escapeHtml(url)}" style="color:${INK};font-weight:bold">${escapeHtml(title)}</a><br>${escapeHtml(detail)}</li>`
		);
		return `<ul style="margin:0 0 16px;padding-left:20px">${items.join("")}</ul>`;
	}
	return block.strong
		? paragraph(block.text, "font-size:18px;line-height:1.4;font-weight:bold")
		: paragraph(block.text);
}

function blockText(block: Block): string {
	if ("pre" in block) return block.pre;
	if ("button" in block) return `${block.button}: ${block.url}`;
	if ("why" in block) return `${block.why} ${CHANGE_WHO}: ${block.url}`;
	if ("alerts" in block) {
		return block.alerts
			.map(({ title, detail, url }) => `- ${title}\n  ${detail}\n  ${url}`)
			.join("\n");
	}
	return block.text;
}

function toContent(
	publicUrl: string,
	subject: string,
	header: Header,
	blocks: Block[],
	preview?: string
): Content {
	const band = header.resolved ? "#eee5d8" : "#f4d320";
	const headingColor = header.resolved ? INK : "#c4122f";
	const sub = header.sub
		? `<p style="margin:8px 0 0;font-size:16px;line-height:1.5;font-weight:bold;color:${INK};overflow-wrap:anywhere">${escapeHtml(header.sub)}</p>`
		: "";
	// Mail apps show the first text in the body beside the subject.
	const hidden = preview
		? `<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${escapeHtml(preview)}</div>\n`
		: "";
	const mark = `<table role="presentation" cellpadding="0" cellspacing="0" border="0" style="margin:0 0 16px"><tr><td style="padding:0 8px 0 0"><img src="${escapeHtml(new URL("/mark.png", publicUrl).href)}" alt="" width="20" height="28" style="display:block;border:0"></td><td style="font-family:Arial,sans-serif;font-size:16px;font-weight:bold;color:${INK}">Flarebell</td></tr></table>`;
	const title = header.sub ? `${header.heading}\n${header.sub}` : header.heading;
	return {
		subject: subject.replace(/\s+/g, " ").slice(0, SUBJECT_MAX),
		text: `${[title, ...blocks.map(blockText)].join("\n\n")}\n`,
		html: `${hidden}<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" bgcolor="#ffffff" style="background:#ffffff;font-family:Arial,sans-serif;color:${INK}"><tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" border="0" style="max-width:640px">
<tr><td align="left" bgcolor="${band}" style="background:${band};padding:24px 16px;font-family:Arial,sans-serif">${mark}<h1 style="margin:0;font-family:'Arial Black',Arial,sans-serif;font-weight:900;font-size:24px;line-height:1.25;color:${headingColor};overflow-wrap:anywhere">${escapeHtml(header.heading)}</h1>${sub}</td></tr>
<tr><td align="left" style="padding:24px 16px;font-family:Arial,sans-serif;color:${INK}">
${blocks.map(blockHtml).join("\n")}
</td></tr>
</table>
</td></tr></table>`,
	};
}

interface StackFormat {
	detect: RegExp;
	frames: (lines: string[]) => string[];
	newestLast?: boolean;
	/** A frame without any arguments it shows, or "" if they can't be told apart. */
	bare?: (frame: string) => string;
}

const matching = (re: RegExp) => (lines: string[]) => lines.filter((line) => re.test(line));

// Cut from the call's "(" to the end: an argument can hold ")" and quotes.
const PHP_CALL = /^(#\d+ (?:\[internal function\]|.*?\(\d+\)): [^(]*)\(.*$/;
const GO_CALL = /\((?!\*).*(?= \S+\.go:\d+$)/;
const ELIXIR_CALL = /^((?:\([^)]*\) )?[^\s("']+:\d+: [^(]*)\(.*$/;
const PYTHON_AFTER_NAME = /^(File "[^"]*", line \d+(?:, in [^\s(]+)?).*$/;
// Greedy: an argument can hold "@", so only the last one surely ends the call.
const FIREFOX_CALL = /^([^(@]*)\(.*@/;

const RUST_FRAME = /^\s*\d+: \S/;
const GO_LOCATION = /^\s+(\S+\.go:\d+)/;
const RUBY_FRAME = /^\s*(?:from )?(\S+:\d+:in [`'][^']*')/;
const PYTHON_FRAME = /^\s*File "[^"]*", line \d+/;
const FIREFOX_FRAME = /^[^@\n]*@(?:(?:blob:)?[a-z][a-z\d+.-]*:\/\/|\[native code\])/i;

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
		bare: (frame) => frame.replace(PYTHON_AFTER_NAME, "$1"),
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
		bare: (frame) => frame.replace(GO_CALL, "()"),
		frames: (lines) =>
			lines.flatMap((line, i) => {
				const location = GO_LOCATION.exec(line)?.[1];
				const fn = lines[i - 1];
				const skipped = /^(goroutine |panic\(|runtime\/debug\.Stack)/.test(fn ?? "");
				return location && fn && /^\S/.test(fn) && !skipped ? [`${fn} ${location}`] : [];
			}),
	},
	{
		detect: /^#\d+ (?:\[internal function\]|.*?\(\d+\)): /,
		frames: matching(/^\s*#\d+ (?!\{main\})\S/),
		bare: (frame) => (PHP_CALL.test(frame) ? frame.replace(PHP_CALL, "$1()") : ""),
	},
	{
		// No "(" or quote in a location: an argument of a call without one can look like it.
		detect: /^\s*(\([^)]*\) )?[^\s("']+:\d+: /,
		frames: matching(/^\s*(\([^)]*\) )?[^\s("']+:\d+: /),
		bare: (frame) => frame.replace(ELIXIR_CALL, "$1()"),
	},
	// Firefox and Safari. Last, so that a message quoting such a line hides no other frames.
	{
		detect: FIREFOX_FRAME,
		frames: matching(FIREFOX_FRAME),
		bare: (frame) => frame.replace(FIREFOX_CALL, "$1()@"),
	},
];

function framesOf(lines: string[], max: number, withArguments = true): string[] {
	const format = STACK_FORMATS.find(({ detect }) => lines.some((line) => detect.test(line)));
	const all = format?.frames(lines) ?? [];
	const picked = format?.newestLast ? all.slice(-max) : all.slice(0, max);
	const trimmed = picked.map((line) => line.trim());
	const bare = withArguments ? undefined : format?.bare;
	return bare ? trimmed.map(bare).filter(Boolean) : trimmed;
}

/**
 * The code positions in a stack, without arguments, and without any line of the error's message,
 * which a stack usually repeats. A message cut at intake can't be told from what follows it, so
 * there are none then.
 */
export function stackFrames({ name, message, stack }: ErrorInfo, max: number): string[] {
	if (messageMayBeCut(message)) return [];
	const first = message.trim().split("\n")[0].trim();
	const lines = (stack ?? "").split("\n").filter((line) => {
		const text = line.trim();
		if (!first || !text) return true;
		return !(message.includes(text) || text === `${name}: ${first}` || text.endsWith(`: ${first}`));
	});
	return framesOf(lines, max, false);
}

function formatError({ name, message, stack }: ErrorInfo): string {
	const picked = framesOf((stack ?? "").split("\n"), STACK_LINES);
	return [message ? `${name}: ${message}` : name, ...picked.map((line) => `  ${line}`)].join("\n");
}

function formatGap(min: number): string {
	const hours = Math.floor(min / 60);
	const rest = min % 60;
	return [hours && formatCount(hours, "hour"), rest && formatCount(rest, "minute")]
		.filter(Boolean)
		.join(" ");
}

function reminderText(
	{ nextInMin, acked, resolvesAt }: NonNullable<NotificationMessage["reminder"]>,
	quiet: boolean
): string {
	const when = acked?.at ? ` at ${formatTime(acked.at)}` : "";
	const who = acked
		? `${acked.by ? actorName(acked.by) : "Someone"} acknowledged this${when}.`
		: "Nobody has acknowledged this yet.";
	const condition = quiet ? "If it stays quiet" : "If errors keep arriving";
	const next = resolvesAt
		? `it resolves itself at ${formatTime(resolvesAt)}`
		: `the next reminder is in ${formatGap(nextInMin)}`;
	return `${who} ${condition}, ${next}.`;
}

/** Flarebell knows a version only from its errors, so this never speaks of a deploy. */
export function newInText({ id, tag, heardAt, errorAt }: NewInVersion): string {
	const gap = errorAt - heardAt;
	const before = gap < 60 ? "less than a minute" : formatGap(Math.floor(gap / 60));
	const heard =
		gap > 0
			? `Flarebell first heard from this version ${before} before this error.`
			: "This was the first error from that version.";
	return `New in ${oneLine(tag || id)}. ${heard}`;
}

export function renderAlert(message: NotificationMessage, team: Team, publicUrl: string): Content {
	const { transition, incident } = message;
	const errors = formatCount(incident.count, "error");
	const since = formatTime(incident.since);
	const service = appName(incident.serviceName, incident.environment);
	const span = `${errors} ${formatSpan(incident.since, incident.lastSeenAt)}`;
	const late = message.at - incident.lastSeenAt > LATE_SEC ? `${span}, received late.` : undefined;
	const summary = {
		open: late ?? `${errors} since ${since}.`,
		still_firing: `${errors} since ${since}, the last one at ${formatTime(incident.lastSeenAt)}.`,
		still_open: `No new errors in the last 24 hours. ${errors} since ${since}, the last one at ${formatTime(incident.lastSeenAt)}.`,
		resolved: `${span}, none since.`,
		regressed: `This was resolved and is failing again: ${late ?? `${errors} since ${since}.`}`,
	}[transition];
	const version = incident.firstSeenVersion;
	const versionName = version?.tag ? `${version.tag} (${version.id})` : version?.id;
	const firstSeen = `First seen ${formatTime(incident.firstSeenAt)}${
		versionName ? ` on version ${versionName}` : ""
	}.`;

	const error = transition === "resolved" ? undefined : incident.error;
	const state = {
		open: "New",
		still_firing: "Still failing",
		still_open: "Still open",
		regressed: "Back again",
		resolved: "Resolved",
	}[transition];

	const headline = oneLine(error?.message ?? "");
	const shortened = headline.endsWith("…");

	return toContent(
		publicUrl,
		`${service}: ${incident.title}`,
		{
			heading: incident.title,
			sub: `${state} in ${service}`,
			resolved: transition === "resolved",
		},
		[
			...(headline ? [{ text: headline, strong: true }] : []),
			...(message.firstError
				? [
						{
							text: `This is ${incident.serviceName}'s first error, so we've sent it to show that alerts work. From now on, you'll get an alert ${afterWords(message.firstError)}.`,
						},
					]
				: []),
			...(transition === "open" && incident.newInVersion
				? [{ text: newInText(incident.newInVersion) }]
				: []),
			{ text: `${summary}\n${firstSeen}` },
			...(message.reminder
				? [{ text: reminderText(message.reminder, transition === "still_open") }]
				: []),
			{
				button: "See the alert",
				url: new URL(`/admin/alerts/${incident.id}`, publicUrl).href,
			},
			...(error && (error.stack || shortened) ? [{ pre: formatError(error) }] : []),
			whyBlock([team], publicUrl),
		],
		`${state}: ${headline || summary}`
	);
}

const STANDING: Partial<Record<IncidentState, string>> = {
	open: "Still open",
	regressed: "Back again",
	acked: "Acknowledged",
	resolved: "Resolved",
};

const alertList = (alerts: CappedAlert[], publicUrl: string) =>
	alerts.map((a) => ({
		title: a.title,
		detail: `${appName(a.service, a.environment)}. ${a.state === "open" && a.failing ? "Still failing" : STANDING[a.state]}, ${formatCount(a.count, "error")}, the last one at ${formatTime(a.last_seen_at)}.`,
		url: new URL(`/admin/alerts/${a.id}`, publicUrl).href,
	}));

const LIST_LIMIT = 50;

function limitedAlerts(alerts: CappedAlert[], publicUrl: string): Block[] {
	const more = alerts.length - LIST_LIMIT;
	return [
		{ alerts: alertList(alerts.slice(0, LIST_LIMIT), publicUrl) },
		...(more > 0
			? [
					{ text: `And ${more.toLocaleString("en-US")} more.` },
					{ button: "See all alerts", url: new URL("/admin/alerts", publicUrl).href },
				]
			: []),
	];
}

const alreadyOpen = (open: CappedAlert[]) =>
	`${formatCount(open.length, "alert")} ${open.length === 1 ? "is" : "are"} already open`;

export function renderOpenAlerts(open: CappedAlert[], publicUrl: string): Content {
	const teams = teamsOf(open);
	const team = nameList(teams.map(({ name }) => name));
	const already = alreadyOpen(open);
	const intro = `You've confirmed your address, so you'll get ${team}'s alerts from now on. ${
		open.length === 1 ? "This one" : "These"
	} started before you joined:`;
	return toContent(
		publicUrl,
		`${already} for ${team}`,
		{ heading: already },
		[{ text: intro }, ...limitedAlerts(open, publicUrl), whyBlock(teams, publicUrl)],
		intro
	);
}

export function renderAdded(
	team: Team,
	apps: string,
	open: CappedAlert[],
	publicUrl: string
): Content {
	const intro = `You'll get an email when one of the team's apps starts failing. ${
		apps ? `Its apps: ${apps}.` : "It has no apps yet."
	}`;
	return toContent(
		publicUrl,
		`You've been added to ${team.name}`,
		{ heading: `You've been added to ${team.name}` },
		[
			{ text: intro },
			{ text: "You don't need to confirm, because you already have for another team." },
			...(open.length > 0
				? [{ text: `${alreadyOpen(open)}:` }, ...limitedAlerts(open, publicUrl)]
				: []),
			whyBlock([team], publicUrl),
		],
		intro
	);
}

export function renderCatchUp(
	missed: CappedAlert[],
	from: number,
	to: number,
	publicUrl: string
): Content {
	const heading = `${formatCount(missed.length, "alert")} you missed`;
	const intro = `We couldn't email you between ${formatTime(from)} and ${formatTime(to)}. This is how each alert stands now.`;
	return toContent(
		publicUrl,
		`${heading} while we couldn't email you`,
		{ heading },
		[{ text: intro }, ...limitedAlerts(missed, publicUrl), whyBlock(teamsOf(missed), publicUrl)],
		intro
	);
}

export function renderSummary(capped: CappedAlert[], publicUrl: string): Content {
	const intro =
		"You reached your hourly limit of alert emails, so these came as one email. This is how each alert stands now.";
	return toContent(
		publicUrl,
		`${formatCount(capped.length, "more alert")}, over your hourly limit`,
		{ heading: "Over your hourly limit" },
		[
			{ text: intro },
			{ alerts: alertList(capped, publicUrl) },
			whyBlock(teamsOf(capped), publicUrl),
		],
		intro
	);
}

export function renderConfirmation(team: string, url: string): Content {
	return toContent(url, `Confirm your alerts for ${team}`, { heading: "Confirm your alerts" }, [
		{
			text: `You've been added to ${team} on Flarebell. Once you confirm, you'll get an email when one of the team's apps starts failing.`,
		},
		{ button: "Confirm my address", url },
		{
			text: "The link works for 7 days. If you weren't expecting this, ignore this email and you won't get any alerts.",
		},
	]);
}

export function renderTest(app: string, url: string): Content {
	return toContent(url, `Test alert for ${app}`, { heading: "Test alert", sub: app }, [
		{ text: `This is a test from Flarebell. Nothing is wrong with ${app}.` },
		{
			text: "If you can read this, alert emails can reach you. Real alerts will come from this address.",
		},
		{ button: "See the app", url },
	]);
}

export function renderNobody(
	{ incident }: NotificationMessage,
	{ team, members }: { team: string; members: number },
	publicUrl: string
): Content {
	const app = appName(incident.serviceName, incident.environment);
	const who = members
		? `Nobody on ${team} has confirmed their address yet`
		: `Nobody is on ${team} yet`;
	return toContent(
		publicUrl,
		`Nobody was emailed about an alert in ${app}`,
		{ heading: "Nobody was emailed about an alert", sub: app },
		[
			{ text: `${incident.title} started failing at ${formatTime(incident.since)}.` },
			{ text: `${who}, so no one was told.` },
			{
				button: "See who gets alerts",
				url: new URL(`/admin/apps/${incident.serviceId}`, publicUrl).href,
			},
			{ text: "You got this because you're the operator of this Flarebell." },
		],
		who
	);
}

export function renderSelfError(where: string, error: ErrorInfo, publicUrl: string): Content {
	return toContent(
		publicUrl,
		`Flarebell hit an error in ${where}: ${error.name}`,
		{ heading: "Flarebell hit an error" },
		[
			{ text: `Flarebell itself failed in ${where}. Alerts may be late or missing.` },
			{ pre: formatError(error) },
			{ text: "You won't be emailed about this again until it's over." },
		]
	);
}

function problemSpan({ startedAt, failedAt }: Problem): string {
	const minutes = Math.floor((failedAt - startedAt) / 60);
	const lasted = minutes > 0 ? `, for ${formatGap(minutes)}` : "";
	return `${formatSpan(startedAt, failedAt)}${lasted}`;
}

export function renderSelfOver(problem: Problem, publicUrl: string): Content {
	const { error, places, quietSec } = problem;
	return toContent(
		publicUrl,
		`Flarebell's error in ${problem.where} is over: ${error.name}`,
		{ heading: "Flarebell's error is over", resolved: true },
		[
			{ text: `Flarebell itself failed ${problemSpan(problem)}.` },
			{ text: `It hasn't happened for ${formatGap(quietSec / 60)}, so it counts as over.` },
			...(places.length > 1 ? [{ text: `It happened in ${places.join(", ")}.` }] : []),
			{ pre: formatError(error) },
		]
	);
}

export function renderEmailBack(problem: Problem, publicUrl: string): Content {
	return toContent(
		publicUrl,
		"Flarebell can send email again",
		{ heading: "Flarebell can send email again", resolved: true },
		[
			{ text: `Flarebell had trouble sending email ${problemSpan(problem)}.` },
			{ text: "Alerts that couldn't be emailed go out in a catch-up email." },
			{ pre: formatError(problem.error) },
		]
	);
}

export function renderWebhookFailing(
	webhook: { name: string; serviceId: string; serviceName: string; error: string },
	publicUrl: string
): Content {
	const heading = "A webhook is failing";
	return toContent(
		publicUrl,
		`Flarebell can't send to the webhook ${webhook.name}`,
		{ heading, sub: webhook.serviceName },
		[
			{
				text: `The webhook ${webhook.name} has failed 6 times for an alert in ${webhook.serviceName}: ${webhook.error}.`,
			},
			{ text: "Flarebell keeps trying for 24 hours from the event." },
			{
				button: "See the webhook",
				url: new URL(`/admin/apps/${encodeURIComponent(webhook.serviceId)}`, publicUrl).href,
			},
			{ text: "You got this because you're the operator of this Flarebell." },
		]
	);
}
