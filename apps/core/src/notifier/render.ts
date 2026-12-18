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

function toContent(
	subject: string,
	paragraphs: string[],
	link?: { label: string; url: string }
): Content {
	const html = paragraphs.map(
		(p) => `<p style="white-space:pre-wrap;overflow-wrap:anywhere">${escapeHtml(p)}</p>`
	);
	if (link) html.push(`<p><a href="${escapeHtml(link.url)}">${link.label}</a></p>`);
	const text = link ? [...paragraphs, `${link.label}: ${link.url}`] : paragraphs;
	return {
		subject: `[flarebell] ${subject}`.replace(/\s+/g, " ").slice(0, SUBJECT_MAX),
		text: `${text.join("\n\n")}\n`,
		html: `<div style="font-family:sans-serif;font-size:16px;line-height:1.5">\n${html.join("\n")}\n</div>`,
	};
}

function formatError({ name, message, stack }: ErrorInfo): string {
	const lines = (stack ?? "").split("\n");
	const isJs = lines.some((line) => /^\s*at /.test(line));
	const frames = lines
		.filter((line) => (isJs ? /^\s*at /.test(line) : /^\s*(\([^)]*\) )?\S+:\d+: /.test(line)))
		.slice(0, STACK_LINES)
		.map((line) => `  ${line.trim()}`);
	return [`${name}: ${message}`, ...frames].join("\n");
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
	const summary = {
		open: `${errors} since ${since}.`,
		still_firing: `Still firing: ${errors} since ${since}.`,
		resolved: `Resolved: ${errors} between ${since} and ${formatTime(incident.lastSeenAt)}, none since.`,
		regressed: `This was resolved and is failing again: ${errors} since ${since}.`,
	}[transition];
	const version = incident.firstSeenVersion;
	const versionName = version?.tag ? `${version.tag} (${version.id})` : version?.id;
	const firstSeen = `First seen ${formatTime(incident.firstSeenAt)}${
		versionName ? ` on version ${versionName}` : ""
	}.`;

	return toContent(
		`${prefix}${title}`,
		[
			title,
			`${summary}\n${firstSeen}`,
			...(incident.error && transition !== "resolved" ? [formatError(incident.error)] : []),
		],
		{ label: "Details", url: new URL(`/admin/incidents/${incident.id}`, publicUrl).href }
	);
}

export function renderSummary(capped: CappedAlert[]): Content {
	const total = capped.reduce((sum, { alerts }) => sum + alerts, 0);
	const lines = capped.map(({ service, title, transition, alerts }) => {
		const times = alerts > 1 ? ` ×${alerts}` : "";
		return `- ${service}: ${title} (${transition.replaceAll("_", " ")}${times})`;
	});
	return toContent(`${formatCount(total, "more alert")} over your hourly limit`, [
		`You reached your hourly email limit. This email replaces ${formatCount(total, "alert")}:`,
		lines.join("\n"),
	]);
}

export function renderConfirmation(team: string, url: string): Content {
	return toContent(
		`confirm alerts for ${team}`,
		[
			`You've been added to ${team} on Flarebell. Once you confirm, you'll get an email when one of the team's services starts failing.`,
			"The link works for 7 days. If you weren't expecting this, ignore this email and you won't get any alerts.",
		],
		{ label: "Confirm", url }
	);
}

export function renderSelfError(where: string, error: ErrorInfo): Content {
	return toContent(`internal error in ${where}: ${error.name}`, [
		`Flarebell itself failed in ${where}. Alerts may be late or missing.`,
		formatError(error),
	]);
}
