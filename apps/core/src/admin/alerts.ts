import { ERROR_KINDS, type ErrorKind } from "@flarebell/shared";
import type { Context } from "hono";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { alertAnswer } from "../api/format";
import type { IncidentState } from "../db/schema";
import { agentPrompt } from "../handoff-ticket";
import { UNTIL_UNMUTED } from "../lifecycle";
import { newInText } from "../notifier/render";
import { MUTE_LENGTHS } from "../services/alert-actions";
import { actorName, type ServiceCtx } from "../services/context";
import { NotFoundError, ValidationError } from "../services/errors";
import { type AlertHandoff, alertHandoff, DAILY_LIMIT } from "../services/handoffs";
import {
	ALERT_TABS,
	type AlertActivity,
	type AlertDelivery,
	type AlertEmail,
	type AlertMoment,
	type AlertNote,
	type AlertRow,
	type AlertTab,
	alertTitle,
	failingNow,
	type getAlert,
	isMuted,
	latestQuiet,
	type listAlerts,
	listServiceOptions,
	tabOf,
} from "../services/incidents";
import type { AdminEnv } from "./access";
import { COPY_SCRIPT_HASH, copyButton, copyScript } from "./copy";
import { demoEmail, isDemo } from "./demo";
import {
	appHref,
	ctxOf,
	describedBy,
	errorSummary,
	fieldError,
	formText,
	type Problem,
} from "./forms";
import {
	ago,
	type Content,
	duration,
	formGuardsUpTo,
	pageHeadersWith,
	shell,
	time,
	timeSpan,
} from "./layout";
import {
	alertOperations,
	handoffOperations,
	NOTE_MAX,
	type Operation,
	runOperation,
} from "./operations";

type Detail = Awaited<ReturnType<typeof getAlert>>;
type Listing = Awaited<ReturnType<typeof listAlerts>>;

interface Service {
	id: string;
	name: string;
}

interface Filters {
	tab: AlertTab;
	service: string | null;
	kind: ErrorKind | null;
}

const NOTICES = [
	"acked",
	"resolved",
	"muted",
	"unmuted",
	"unchanged",
	"stillmuted",
	"notmuted",
	"signin",
	"undone",
	"notundone",
	"undosignin",
	"noted",
	"notesignin",
] as const;

type Notice = (typeof NOTICES)[number];

type DoneNotice = "acked" | "resolved" | "muted" | "undosignin";

interface Page {
	filters: Filters;
	services: Service[];
	list: Listing;
	detail: Detail | null;
	/** For the alert in `detail`. */
	handoff?: AlertHandoff;
	/** For the alert in `detail`. */
	prompt?: string;
	/** Links to the emails, which only the demo keeps. */
	demo?: boolean;
	view: "list" | "detail";
	/** The latest error that hasn't sent an alert, when the list is empty. */
	quiet?: Awaited<ReturnType<typeof latestQuiet>>;
	notice?: Notice;
	/** A note that couldn't be added, as typed, so that it isn't lost. */
	refused?: { text: string; problem: Problem };
	/** The alert just acknowledged, resolved or muted, to say so above the list. */
	done?: { id: string; title: string; notice: DoneNotice };
	now: number;
}

const STATE_WORDS: Record<IncidentState, string> = {
	observing: "Observing",
	open: "Open",
	acked: "Acknowledged",
	regressed: "Back again",
	resolved: "Resolved",
	expired: "Expired",
};

function stateWords(alert: Pick<AlertRow, "state" | "resolved_at" | "resolved_by">): string {
	if (alert.state !== "resolved" || alert.resolved_at === null) return STATE_WORDS[alert.state];
	return alert.resolved_by ? `Resolved by ${actorName(alert.resolved_by)}` : "Went quiet";
}

const KIND_WORDS: Record<ErrorKind, { option: string; many: string }> = {
	request: { option: "Web request", many: "web requests" },
	page: { option: "Page", many: "pages" },
	job: { option: "Job", many: "jobs" },
	process: { option: "Process", many: "processes" },
	log: { option: "Log", many: "logs" },
	browser: { option: "Browser", many: "the browser" },
};

const TRANSITION_WORDS: Record<string, string> = {
	open: "New",
	still_firing: "Still failing",
	still_open: "Still open",
	regressed: "Back again",
	resolved: "Resolved",
};

const css = raw(`
.list > p { margin-top: 0; }
.list li { margin-bottom: 10px; }
.row { --row: #f4d320; --fg: #43271c; display: block; min-height: 44px; padding: 16px; background: var(--row); color: var(--fg); text-decoration: none; }
.row.pale { --row: #eee5d8; }
.row[aria-current="true"] { box-shadow: inset 0 0 0 3px var(--row), inset 0 0 0 6px var(--fg); }
.row .t { display: block; font-size: 20px; font-weight: 800; line-height: 1.2; }
.row .msg { display: block; margin-top: 4px; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; }
.state, .nobody { padding: 0 8px; font-weight: 700; overflow-wrap: anywhere; }
.state { background: var(--fg); color: var(--row); }
.nobody { background: #c4122f; color: #fff; }
.back { display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 8px; }
.filters.own { display: none; }
/* The first alert should start high up on a phone. */
@media (max-width: 899px) {
	header .wrap { gap: 10px; padding-top: 8px; padding-bottom: 12px; }
	h1 { font-size: 34px; }
	.filters .ctl { padding: 0 10px; }
	main.wrap { padding-top: 12px; }
	main[data-view="list"] { display: flex; flex-direction: column; }
	main[data-view="list"] .note { order: 1; margin: 16px 0 0; }
}
.detail h1, .detail h2 { margin: 0 0 8px; color: inherit; font-size: 28px; line-height: 1.2; }
.lede { margin: 0 0 16px; font-weight: 700; }
.acts { display: flex; flex-wrap: wrap; gap: 8px 16px; }
.acts form { margin: 0; }
.notice form { margin: 8px 0 0; }
.acts .mute { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.acts .ctl { border-color: var(--ink); color: var(--ink); }
.acts select.ctl { max-width: 12rem; color: #43271c; }
.acts + p { margin: 8px 0 0; }
.acts.agent { margin-top: 16px; }
.acts.copy { align-items: center; }
.acts [hidden] { display: none; }
.error p { margin: 8px 0 0; }
.prompt summary { min-height: 44px; padding: 10px 0; font-weight: 700; cursor: pointer; }
.prompt .field { margin-bottom: 0; }
.happened > li { border-top: 1px solid currentColor; }
.happened > li.action { padding: 10px 0; }
.happened summary { min-height: 44px; padding: 10px 0; cursor: pointer; }
.problem { display: inline-block; padding: 0 8px; background: #c4122f; color: #fff; }
.emails { padding-left: 16px; }
.emails li { padding: 8px 0; border-top: 1px solid currentColor; }
.emails span { display: block; }
.add-note .field { margin-bottom: 8px; }
.add-note textarea { min-height: 88px; font: inherit; }
.add-note .ctl { border-color: var(--ink); color: var(--ink); }
.add-note + * { margin-top: 24px; }
.happened p { margin: 0; }
.said { white-space: pre-wrap; }
.said + p { margin-top: 4px; }
[data-view="list"] .detail, [data-view="detail"] .list { display: none; }
[data-view="list"] .row[aria-current="true"] { box-shadow: none; }
@media (min-width: 900px) {
	.row .t { font-size: 24px; }
	.cols { display: flex; align-items: flex-start; gap: 32px; }
	.list, [data-view] .list { display: block; flex: 1 1 560px; min-width: 0; }
	/* Stays in view, so that an alert chosen far down the list is read beside its row. */
	.detail, [data-view] .detail { display: block; flex: 1 1 460px; min-width: 0; position: sticky; top: 0; max-height: 100vh; overflow-y: auto; padding: 8px; }
	[data-view="list"] .row[aria-current="true"] { box-shadow: inset 0 0 0 3px var(--row), inset 0 0 0 6px var(--fg); }
	.back { display: none; }
	.filters.own { display: flex; }
}
`);

const plural = (n: number, noun: string) =>
	`${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

function query({ tab, service, kind }: Filters, notice?: Notice, alert?: string): string {
	const params = new URLSearchParams();
	if (tab !== "review") params.set("state", tab);
	if (service) params.set("service", service);
	if (kind) params.set("kind", kind);
	if (notice) params.set("notice", notice);
	if (alert) params.set("alert", alert);
	const text = params.toString();
	return text ? `?${text}` : "";
}

const listHref = (filters: Filters, notice?: Notice, alert?: string) =>
	`/admin/alerts${query(filters, notice, alert)}`;
const alertHref = (id: string, filters: Filters, notice?: Notice) =>
	`/admin/alerts/${encodeURIComponent(id)}${query(filters, notice)}`;
const actionHref = (
	id: string,
	action: keyof typeof PRESSES | "mute" | "note" | "agent",
	filters: Filters
) => `/admin/alerts/${encodeURIComponent(id)}/${action}${query(filters)}`;

function frame(
	title: string,
	headerExtra: Content | "",
	view: string,
	content: Content,
	/** The alert's own page, where the alert has the heading. */
	ownPage = false
) {
	return shell({
		title,
		active: "alerts",
		skip: ownPage
			? { id: "alert", label: "Skip to the alert", inside: true }
			: { id: "alerts", label: "Skip to alerts" },
		heading: !ownPage,
		view,
		headerExtra,
		css,
		content,
	});
}

function filterControls(
	{ filters, services, list }: Pick<Page, "filters" | "services" | "list">,
	ownPage: boolean
): Content {
	const tabs = ALERT_TABS.map(
		({ id, label }) =>
			html`<a class="ctl" href="${listHref({ ...filters, tab: id })}"${
				filters.tab === id ? raw(' aria-current="page"') : ""
			}>${label} ${list.counts[id].toLocaleString("en-US")}</a>`
	);
	const options = services.map(
		({ id, name }) =>
			html`<option value="${id}"${filters.service === id ? raw(" selected") : ""}>${name}</option>`
	);
	return html`<nav class="filters${ownPage ? " own" : ""}" aria-label="Filter alerts">
${tabs}
<form method="get" action="/admin/alerts">
${filters.tab === "review" ? "" : html`<input type="hidden" name="state" value="${filters.tab}">`}
<label for="service">App</label>
<select class="ctl" id="service" name="service">
<option value="">All apps</option>
${options}
</select>
${
	list.otherKinds || filters.kind
		? html`<label for="kind">Kind</label>
<select class="ctl" id="kind" name="kind">
<option value="">All kinds</option>
${ERROR_KINDS.map(
	(kind) =>
		html`<option value="${kind}"${filters.kind === kind ? raw(" selected") : ""}>${KIND_WORDS[kind].option}</option>`
)}
</select>`
		: ""
}
<button class="ctl" type="submit">Apply</button>
</form>
</nav>`;
}

const heading = (toReview: number) =>
	toReview === 0 ? "Nothing to review" : `${plural(toReview, "alert")} to review`;

const mutedWords = (until: number) =>
	until >= UNTIL_UNMUTED ? html`Muted until someone unmutes it` : html`Muted until ${time(until)}`;

function row(alert: AlertRow, filters: Filters, chosen: string | undefined, now: number): Content {
	const service =
		alert.environment === "production" ? alert.service : `${alert.service} (${alert.environment})`;
	const failing = failingNow(alert, now);
	const status =
		alert.state === "resolved"
			? html`<span class="state">${stateWords(alert)}</span>`
			: failing
				? html`<span class="state">Failing now</span>`
				: html`<span>Quiet for ${duration(now - alert.last_seen_at)}</span>`;
	// The fragment keeps the page at this row when the alert opens beside the list.
	return html`<li><a class="row${failing ? "" : " pale"}" id="row-${alert.id}" href="${alertHref(alert.id, filters)}#row-${alert.id}"${
		alert.id === chosen ? raw(' aria-current="true"') : ""
	}>
<span class="t">${alert.title}</span>
${alert.error_message ? html`<span class="msg">${alert.error_message}</span>` : ""}
<span class="meta">
${isMuted(alert, now) ? html`<span class="state">${mutedWords(alert.muted_until as number)}</span>` : ""}
${status}
${alert.state === "regressed" ? html`<span class="state">${STATE_WORDS.regressed}</span>` : ""}
${alert.state === "acked" && filters.tab === "muted" ? html`<span class="state">${STATE_WORDS.acked}</span>` : ""}
${
	alert.emails === 0 && alert.sends && !alert.confirmed && !alert.hooked
		? html`<strong class="nobody">Nobody was emailed</strong>`
		: ""
}
<span>${service}</span>
<span>${plural(alert.count, "error")}</span>
<span>last ${ago(alert.last_seen_at, now)}</span>
</span>
</a></li>`;
}

function alertList({ filters, list, now }: Page, chosen: string | undefined): Content {
	const total = list.counts[filters.tab];
	return html`${
		total > list.rows.length
			? html`<p>Showing the ${list.rows.length} most recently seen of ${total.toLocaleString("en-US")}.</p>`
			: ""
	}
<ul>
${list.rows.map((alert) => row(alert, filters, chosen, now))}
</ul>`;
}

const EMPTY_TAB: Record<AlertTab, (forApp: string) => string> = {
	review: (forApp) => `Nothing to review${forApp}.`,
	acked: (forApp) => `No alerts${forApp} are acknowledged.`,
	resolved: (forApp) => `No alerts${forApp} are resolved.`,
	muted: (forApp) => `No alerts${forApp} are muted.`,
};

function emptyList({ filters, services, list, quiet, now }: Page): Content {
	const app = services.find((s) => s.id === filters.service);
	const arrived = quiet
		? html`<p>An error from ${quiet.service} arrived ${ago(quiet.at, now)}. It hasn't sent an alert. <a href="${appHref(quiet.serviceId)}#check">See what it takes</a></p>`
		: "";
	if (app || filters.kind) {
		const what = filters.kind
			? `${KIND_WORDS[filters.kind].many}${app ? ` in ${app.name}` : ""}`
			: app?.name;
		return html`<p>${EMPTY_TAB[filters.tab](` for ${what}`)}${
			filters.kind
				? html` <a href="${listHref({ ...filters, kind: null })}">Show all kinds</a>`
				: ""
		}${app ? html` <a href="${listHref({ ...filters, service: null })}">Show all apps</a>` : ""}</p>${arrived}`;
	}
	if (Object.values(list.counts).every((count) => count === 0)) {
		return html`<p>There are no alerts yet.${
			quiet ? "" : " Alerts appear here once a connected app starts failing."
		}${
			services.length === 0
				? html` <a href="/admin/apps/new">Connect an app</a> to get started.`
				: ""
		}</p>${arrived}`;
	}
	return html`<p>${EMPTY_TAB[filters.tab]("")}</p>${arrived}`;
}

const delivery = (email: AlertEmail) => {
	if (email.summary_id?.startsWith("catchup:")) return "caughtUp";
	if (email.missed_since !== null && email.summary_id === null) return "waiting";
	return email.status;
};

const EMAIL_RESULT = (email: AlertEmail): Content | string =>
	({
		caughtUp: "Sent in a catch-up email",
		waiting: "Waiting to be sent",
		sent: "Sent",
		failed: html`Failed${email.error ? html`: ${email.error}` : ""}`,
		capped: "Held back by the hourly limit",
	})[delivery(email)];

function sampleBlock(sample: Detail["sample"]): Content {
	if (!sample) {
		return html`<p>There is no sample of this error to show. It was deleted or couldn't be saved.</p>`;
	}
	if (!sample.error) {
		const where = sample.route ?? sample.path;
		return html`<p>No error was captured. The request was <strong>${sample.method}${where ? ` ${where}` : ""}</strong> and it returned status ${sample.status}.</p>`;
	}
	const { name, message, stack } = sample.error;
	const title = message ? `${name}: ${message}` : name;
	// A stack usually starts with the title, which is then copied once.
	const [block, pre] = stack?.startsWith(title)
		? ["", raw(' id="error"')]
		: [raw(' id="error"'), ""];
	return html`<div class="error"${block}><p><strong>${title}</strong></p>${stack ? html`<pre${pre}>${stack}</pre>` : ""}</div>`;
}

type Told = Pick<
	Detail,
	| "state"
	| "count"
	| "since"
	| "last_seen_at"
	| "resolved_at"
	| "resolved_by"
	| "resolve_after_min"
	| "activity"
> &
	Partial<Pick<Detail, "current">>;

/** How the alert stands, in one or two sentences. */
export function sentence(alert: Told, now: number): Content {
	const { state, count, since, last_seen_at: last } = alert;
	const span = since === undefined ? undefined : last - since;
	const errors =
		count === 1
			? "It failed once"
			: `${count.toLocaleString("en-US")} errors${
					span === undefined ? "" : ` in ${span < 60 ? "under a minute" : duration(span)}`
				}`;
	const lastOne = html`${errors}${count === 1 ? "," : ", the last one"} ${ago(last, now)}.`;
	if (state === "resolved") {
		if (alert.resolved_at === null) return html`Resolved. ${lastOne}`;
		const how = alert.resolved_by ? `Resolved by ${actorName(alert.resolved_by)}` : "Went quiet";
		return html`${how} ${ago(alert.resolved_at, now)}. ${errors}.`;
	}
	const back = state === "regressed";
	const lead = failingNow(alert, now)
		? back
			? "Failing again after being resolved."
			: "Failing now."
		: `${back ? "Back again after being resolved, and quiet" : "Quiet"} for ${duration(now - last)}.`;
	if (state !== "acked") return html`${lead} ${lastOne}`;
	const { ackedBy, ackedAt } = alert.current ?? {};
	// The activity shown is only the latest, which the acknowledgement can be older than.
	const ack =
		alert.activity.find((entry) => entry.action === "incident.ack") ??
		(ackedBy && ackedAt ? { actor: ackedBy, at: ackedAt } : undefined);
	return html`${lead} ${lastOne} ${
		ack ? html`Acknowledged by ${actorName(ack.actor)} ${ago(ack.at, now)}.` : "Acknowledged."
	}`;
}

const ACTIVITY_WORDS: Record<AlertActivity["action"], string> = {
	"incident.ack": "Acknowledged",
	"incident.resolve": "Marked as resolved",
	"incident.undo_resolve": "Resolve undone",
	"incident.mute": "Muted",
	"incident.unmute": "Unmuted",
	"incident.send_to_agent": "Sent to an agent",
};

const EVENT_LINE: Record<string, string> = {
	open: "Alert opened",
	regressed: "Alert back again",
	resolved: "Alert resolved",
	acknowledged: "Alert acknowledged",
};

/** A webhook event under the name its email would have, so that the two read alike. */
const TRANSITION_OF: Record<string, string> = {
	"alert.opened": "open",
	"alert.still_failing": "still_firing",
	"alert.still_open": "still_open",
	"alert.reopened": "regressed",
	"alert.acknowledged": "acknowledged",
	"alert.resolved": "resolved",
};

const byMessage = <T extends { message_id: string }>(rows: T[]) =>
	rows.reduce(
		(found, row) => found.set(row.message_id, [...(found.get(row.message_id) ?? []), row]),
		new Map<string, T[]>()
	);

const isReminder = (transition: string) =>
	transition === "still_firing" || transition === "still_open";

const MOMENT_WORDS: Record<AlertMoment["kind"], string> = {
	open: "Alert opened",
	regressed: "Alert back again",
	resolved: "Went quiet and resolved",
};

type Happening =
	| { at: number; action: AlertActivity }
	| { at: number; moment: AlertMoment }
	| { at: number; note: AlertNote }
	| Telling;

/** The emails and webhook deliveries of one event, or of reminders in a row. */
interface Telling {
	at: number;
	from: number;
	transition: string;
	events: number;
	emails: AlertEmail[];
	deliveries: AlertDelivery[];
}

/** Newest first. Reminders with nothing between them are one line. */
function happenings({
	emails,
	activity,
	moments,
	notes,
	deliveries,
}: Pick<Detail, "emails" | "activity" | "moments" | "notes" | "deliveries">): Happening[] {
	const sent = byMessage(emails);
	const hooked = byMessage(deliveries);
	const all: Happening[] = [
		// What people did comes first, so that in the same second as an email it counts as after it.
		...activity.map((action) => ({ at: action.at, action })),
		...notes.map((note) => ({ at: note.at, note })),
		// A moment that was emailed, or sent to a webhook, is that line.
		...moments
			.filter((moment) => !sent.has(moment.id) && !hooked.has(moment.id))
			.map((moment) => ({ at: moment.at, moment })),
		...[...new Set([...sent.keys(), ...hooked.keys()])].map((id) => {
			const emails = sent.get(id) ?? [];
			const deliveries = hooked.get(id) ?? [];
			// A delivery's time is its last attempt's, so it only counts where there is no other.
			const at = emails.length
				? Math.min(...emails.map((email) => email.sent_at))
				: (moments.find((moment) => moment.id === id)?.at ??
					Math.min(...deliveries.map((delivery) => delivery.at)));
			const transition = emails[0]?.transition ?? TRANSITION_OF[deliveries[0].type];
			return { at, from: at, transition, events: 1, emails, deliveries };
		}),
	].sort((a, b) => b.at - a.at);
	const lines: Happening[] = [];
	for (const next of all) {
		const line = lines.at(-1);
		if (
			line &&
			"emails" in line &&
			"emails" in next &&
			isReminder(line.transition) &&
			isReminder(next.transition)
		) {
			line.from = next.from;
			line.events++;
			line.emails.push(...next.emails);
			line.deliveries.push(...next.deliveries);
		} else lines.push(next);
	}
	return lines;
}

const webhooks = (n: number) => `${n} ${n === 1 ? "webhook" : "webhooks"}`;

const deliveryResult = ({ status, error }: AlertDelivery): Content | string =>
	status === "delivered"
		? "Sent"
		: html`${status === "failed" ? "Failed" : "Trying again"}: ${error}`;

function toldLine({ transition, events, emails, deliveries, from, at }: Telling): Content {
	const count = (result: string) => emails.filter((email) => delivery(email) === result).length;
	const reached = count("sent") + count("caughtUp");
	const delivered = deliveries.filter((d) => d.status === "delivered").length;
	const emailed = reached
		? `${reached} ${reached === 1 ? "person" : "people"} emailed`
		: emails.length
			? "nobody emailed"
			: "";
	const hooks = delivered
		? `${webhooks(delivered)} sent`
		: deliveries.length
			? "no webhook sent"
			: "";
	const name = isReminder(transition) ? "Reminder" : (EVENT_LINE[transition] ?? transition);
	const what =
		events > 1
			? `${events} reminders${reached ? " emailed" : ""}${
					delivered ? `${reached ? " and" : ""} sent to webhooks` : ""
				}`
			: [name, emailed, hooks].filter(Boolean).join(", ");
	const problems = [
		["failed", "failed"],
		["capped", "held back by the hourly limit"],
		["waiting", "waiting to be sent"],
	].flatMap(([result, words]) => (count(result) ? [`${count(result)} ${words}`] : []));
	for (const [status, words] of [
		["failed", "failed"],
		["retrying", "being tried again"],
	]) {
		const found = deliveries.filter((d) => d.status === status).length;
		if (found) problems.push(`${webhooks(found)} ${words}`);
	}
	return html`<li><details>
<summary>${what}, ${events > 1 ? timeSpan(from, at) : time(at)}${
		problems.length ? html` <strong class="problem">${problems.join(", ")}</strong>` : ""
	}</summary>
<ol class="emails">
${emails.map(
	(email) => html`<li>
<span><strong>${TRANSITION_WORDS[email.transition] ?? email.transition}</strong> ${time(email.sent_at)}</span>
<span>To ${email.recipient}</span>
<span>${EMAIL_RESULT(email)}</span>
</li>`
)}
${deliveries.map((delivery) => {
	const transition = TRANSITION_OF[delivery.type];
	return html`<li>
<span><strong>${TRANSITION_WORDS[transition] ?? EVENT_LINE[transition]}</strong> ${time(delivery.at)}</span>
<span>Webhook ${delivery.webhook_name}</span>
<span>${deliveryResult(delivery)}</span>
</li>`;
})}
</ol>
</details></li>`;
}

function happeningLine(line: Happening): Content {
	if ("emails" in line) return toldLine(line);
	if ("note" in line) {
		return html`<li class="action"><p class="said">${line.note.body}</p>
<p>Note by ${actorName(line.note.actor)}, ${time(line.at)}</p></li>`;
	}
	const what =
		"moment" in line
			? MOMENT_WORDS[line.moment.kind]
			: `${ACTIVITY_WORDS[line.action.action]} by ${actorName(line.action.actor)}`;
	return html`<li class="action">${what}, ${time(line.at)}</li>`;
}

function noteForm(id: string, filters: Filters, refused: Page["refused"]): Content {
	const problem = refused?.problem;
	// The browser drops a newline right after <textarea>, so there is one to drop.
	return html`<form class="add-note" method="post" action="${actionHref(id, "note", filters)}">
<div class="field">
<label for="note">Note</label>
${fieldError("note", problem)}
<textarea id="note" name="text" rows="3" required maxlength="${NOTE_MAX}" ${describedBy("note", problem, false)}>
${refused?.text ?? ""}</textarea>
</div>
<button class="ctl" type="submit">Add note</button>
</form>`;
}

function whatHappened(detail: Detail, { filters, refused }: Page): Content {
	const lines = happenings(detail);
	return html`<h3>What happened</h3>
${noteForm(detail.id, filters, refused)}
${detail.emails.length ? "" : html`<p>No emails have been sent about this alert.</p>`}
${detail.olderEmails ? html`<p>Only the latest ${detail.emails.length} emails are shown.</p>` : ""}
${detail.olderNotes ? html`<p>Only the latest ${detail.notes.length} notes are shown.</p>` : ""}
${detail.olderDeliveries ? html`<p>Only the latest ${detail.deliveries.length} webhook deliveries are shown.</p>` : ""}
${lines.length ? html`<ol class="happened">${lines.map(happeningLine)}</ol>` : ""}`;
}

function noticeText(detail: Detail, notice: Notice | undefined, now: number): string | undefined {
	const muted = isMuted(detail, now);
	if (notice === "stillmuted" && muted) return "Nothing changed. This alert was already muted.";
	if (notice === "notmuted" && !muted) return "Nothing changed. This alert wasn't muted.";
	if (notice === "unmuted" && !muted && detail.activity[0]?.action === "incident.unmute") {
		return "Unmuted. The next new error sends an email.";
	}
	if (notice === "noted" && detail.notes.length > 0) return "Note added.";
	if (notice === "notesignin") {
		return "Your note wasn't saved. Write it again and add it.";
	}
	if (notice === "signin") {
		return "Nothing was changed. If you pressed a button and then had to sign in again, press it again if it's still here.";
	}
	if (notice === "unchanged" && (detail.state === "acked" || detail.state === "resolved")) {
		return `Nothing changed. This alert was already ${STATE_WORDS[detail.state].toLowerCase()}.`;
	}
	if (notice === "undone" && detail.activity[0]?.action === "incident.undo_resolve") {
		return "Undone. This alert is as it was before it was marked as resolved.";
	}
	if (notice === "notundone") {
		return detail.state === "resolved"
			? "Nothing changed. There is nothing to undo on this alert."
			: "Nothing changed. This alert is already open again: the error came back, or Undo was already pressed.";
	}
}

const canEmail = (detail: Detail) => Boolean(detail.sends && detail.confirmed);

function reach(detail: Detail): Content | "" {
	const [failing] = detail.failingWebhooks;
	// With no one to email, a failing webhook can mean that no one is told.
	if (detail.sends && !detail.confirmed && failing) {
		return html`<div class="notice"><p><strong>A webhook is failing:</strong> ${failing.name} ${failing.error}, and no one on this app's team gets email. <a href="/admin/apps/${encodeURIComponent(detail.service_id)}">See the app's page</a></p></div>`;
	}
	if (detail.emails.length > 0) return "";
	if (!detail.sends) {
		return html`<p>Emails aren't sent for ${detail.environment}, as this app is set up.</p>`;
	}
	if (detail.confirmed || detail.hooked) return "";
	return html`<div class="notice"><p><strong>Nobody was emailed:</strong> no one on this app's team has confirmed their address. <a href="/admin/apps/${encodeURIComponent(detail.service_id)}">See the app's page</a></p></div>`;
}

function actions(detail: Detail, filters: Filters, now: number): Content {
	const firing = detail.state === "open" || detail.state === "regressed";
	const active = firing || detail.state === "acked";
	const muted = isMuted(detail, now);
	const emails = canEmail(detail) && !muted;
	const resolving = muted
		? "Mark as resolved ends the alert now. It stays muted."
		: emails
			? "Mark as resolved ends the alert now, without an email. If the error comes back, you get an email again."
			: "Mark as resolved ends the alert now. If the error comes back, the alert reopens.";
	const note = [
		firing &&
			(emails
				? "Acknowledge means \u201cI'm on it\u201d: reminder emails come less often."
				: "Acknowledge records that you've seen it."),
		!muted && "Mute means \u201cthis isn't a problem\u201d: emails stop.",
		muted &&
			(active
				? "Unmute to get emails again. The next new error sends one."
				: "Unmute to get emails again if the error comes back."),
		active && resolving,
		active &&
			detail.autoResolve &&
			`Left alone, it still resolves by itself when the error stops${emails ? " and sends the usual email" : ""}.`,
	];
	const form = (action: "ack" | "resolve" | "unmute", look: string, label: string) =>
		html`<form method="post" action="${actionHref(detail.id, action, filters)}">
<button class="${look}" type="submit" aria-describedby="actions-note">${label}</button>
</form>`;
	const muteForm = html`<form class="mute" method="post" action="${actionHref(detail.id, "mute", filters)}">
<label for="mute-for">How long</label>
<select class="ctl" id="mute-for" name="for">
${MUTE_LENGTHS.map(({ id, label }) => html`<option value="${id}">${label}</option>`)}
</select>
<button class="ctl" type="submit" aria-describedby="actions-note">Mute</button>
</form>`;
	return html`<div class="acts">
${firing ? form("ack", "btn", "Acknowledge") : ""}
${active ? form("resolve", "ctl", "Mark as resolved") : ""}
${muted ? form("unmute", "ctl", "Unmute") : muteForm}
</div>
<p id="actions-note">${note.filter(Boolean).join(" ")}</p>`;
}

function facts(detail: Detail): Content {
	const { sample, version } = detail;
	const where = sample?.route ?? sample?.path;
	return html`<h3>Details</h3>
<dl>
<dt>App</dt><dd><a href="/admin/apps/${encodeURIComponent(detail.service_id)}">${detail.service}</a>${
		detail.environment === "production" ? "" : ` (${detail.environment})`
	}</dd>
${
	sample?.method && (sample.errorKind ?? "request") === "request"
		? html`<dt>Request</dt><dd>${sample.method}${where ? ` ${where}` : ""}, status ${sample.status}</dd>`
		: ""
}
${version ? html`<dt>First seen on version</dt><dd>${version.tag ? `${version.tag} (${version.id})` : version.id}</dd>` : ""}
<dt>First seen</dt><dd>${time(detail.first_seen_at)}</dd>
<dt>Last seen</dt><dd>${time(detail.last_seen_at)}</dd>
${detail.total > detail.count ? html`<dt>Errors since first seen</dt><dd>${detail.total.toLocaleString("en-US")}</dd>` : ""}
<dt>Fingerprint</dt><dd>${detail.app_fingerprint ?? detail.fingerprint}</dd>
</dl>
${detail.behind ? html`<p>These numbers can be a few minutes old.</p>` : ""}`;
}

function handoffBlock(detail: Detail, filters: Filters, handoff: AlertHandoff): Content | "" {
	const form = (label: string, files: string) =>
		html`<div class="acts agent"><form method="post" action="${actionHref(detail.id, "agent", filters)}">
<button class="ctl" type="submit" aria-describedby="agent-note">${label}</button>
</form></div>
<p id="agent-note">${files}</p>`;
	const files = (project: string) => `Files a ticket in ${project}.`;
	switch (handoff.state) {
		case "off":
			return "";
		case "stopped":
			return html`<p>Sending alerts to an agent is stopped. <a href="/admin/projektor">Start it again</a></p>`;
		case "limit":
			return html`<p>This app has sent ${DAILY_LIMIT} alerts to an agent today, which is the limit. It can send more after 00:00 UTC.</p>`;
		case "ready":
			return form("Send to agent", files(handoff.project));
		case "sending":
			return html`<p>Being sent. Reload this page in a minute.</p>`;
		case "filed":
			return html`<p>Sent to an agent: ${
				handoff.href ? html`<a href="${handoff.href}">${handoff.ref}</a>` : handoff.ref
			}</p>
${handoff.commentError ? html`<p><strong class="problem">The ticket wasn't told that this alert came back: ${handoff.commentError}</strong></p>` : ""}`;
		case "failed":
			return html`<p><strong class="problem">Filing failed: ${handoff.error}</strong></p>
${handoff.retry ? form("Try again", files(handoff.project)) : html`<p>Reload this page in a minute to try again.</p>`}`;
	}
}

function demoEmails({ id, emails }: Detail): Content {
	return html`<h3>Emails</h3>
<p>What this alert would have sent to the team.</p>
<ul>${[...byMessage(emails)].map(
		([messageId, [email]]) =>
			html`<li><a class="link" href="/admin/alerts/${encodeURIComponent(id)}/emails/${encodeURIComponent(messageId)}"><span>${TRANSITION_WORDS[email.transition]}, ${time(email.sent_at)}</span></a></li>`
	)}</ul>`;
}

function promptBlock(prompt: string): Content {
	return html`<details class="prompt">
<summary>Prompt for Claude</summary>
<div class="field">
<label for="prompt">Prompt to copy</label>
<p class="hint" id="prompt-hint">Paste it into Claude Code in this app's repository.</p>
<textarea id="prompt" rows="12" readonly spellcheck="false" aria-describedby="prompt-hint">
${prompt}</textarea>
</div>
</details>`;
}

function details(detail: Detail, page: Page, ownPage: boolean): Content {
	const { filters, notice, refused, now } = page;
	const noticeLine = noticeText(detail, notice, now);
	// Focusable, because it scrolls on its own beside the list.
	return html`<section class="detail" id="alert" tabindex="0" aria-labelledby="detail-title">
${noticeLine ? html`<div class="notice" role="status"><p>${noticeLine}</p></div>` : ""}
${refused ? errorSummary([["note", refused.problem]]) : ""}
<a class="back" href="${listHref(filters)}">All alerts</a>
${
	ownPage
		? html`<h1 id="detail-title">${detail.title}</h1>`
		: html`<h2 id="detail-title">${detail.title}</h2>`
}
<p class="lede">${sentence(detail, now)}</p>
${detail.newInVersion ? html`<p class="lede">${newInText(detail.newInVersion)}</p>` : ""}
${
	isMuted(detail, now)
		? html`<p class="lede">${mutedWords(detail.muted_until as number)}. No emails are sent about it.</p>`
		: ""
}
${reach(detail)}
${actions(detail, filters, now)}
${page.handoff ? handoffBlock(detail, filters, page.handoff) : ""}
${page.demo ? demoEmails(detail) : ""}
<h3>Error</h3>
<div class="acts copy">
${detail.sample?.error ? copyButton("error", "Copy error", "Error copied.") : ""}
${page.prompt ? copyButton("prompt", "Copy prompt for Claude", "Prompt copied.") : ""}
<span id="copied" aria-live="polite"></span>
</div>
${sampleBlock(detail.sample)}
${page.prompt ? promptBlock(page.prompt) : ""}
${facts(detail)}
${whatHappened(detail, page)}
${ownPage ? html`<p>All times are in UTC.</p>` : ""}
${copyScript}
</section>`;
}

const DONE_WORDS: Record<DoneNotice, string> = {
	acked: "Acknowledged",
	resolved: "Marked as resolved",
	muted: "Muted",
	undosignin: "Nothing was undone. If you had to sign in again, press Undo again. Still resolved",
};

function doneMessage({ done, filters }: Page): Content | "" {
	if (!done) return "";
	const tab = done.notice === "undosignin" ? "resolved" : done.notice;
	return html`<div class="notice" role="status"><p>${DONE_WORDS[done.notice]}: <a href="${alertHref(done.id, { ...filters, tab })}">${done.title}</a></p>${
		tab === "resolved"
			? html`<form method="post" action="${actionHref(done.id, "undo", filters)}"><button class="ctl" type="submit">Undo</button></form>`
			: ""
	}</div>`;
}

export function renderAlerts(page: Page): Content {
	const { list, detail, view } = page;
	const chosen = detail?.id;
	const ownPage = view === "detail" && detail !== null;
	return frame(
		ownPage ? detail.title : heading(list.counts.review),
		filterControls(page, ownPage),
		view,
		html`${doneMessage(page)}
${ownPage ? "" : html`<p class="note">All times are in UTC. Counts and last seen times in the list can be a few minutes behind.</p>`}
<div class="cols">
<div class="list">
${list.rows.length === 0 ? emptyList(page) : alertList(page, chosen)}
</div>
${detail ? details(detail, page, ownPage) : ""}
</div>`,
		ownPage
	);
}

export function renderNotFound(filters: Filters): Content {
	return frame(
		"Alert not found",
		"",
		"list",
		html`<p>This alert doesn't exist. <a href="${listHref(filters)}">Back to all alerts</a></p>`
	);
}

export const alertPages = new Hono<AdminEnv>();

alertPages.use(...pageHeadersWith(COPY_SCRIPT_HASH));

function readFilters(c: Context<AdminEnv>, services: Service[]): Filters {
	const { state, service, kind } = c.req.query();
	return {
		tab: ALERT_TABS.find((t) => t.id === state)?.id ?? "review",
		service: services.find((s) => s.id === service)?.id ?? null,
		kind: ERROR_KINDS.find((k) => k === kind) ?? null,
	};
}

async function show(c: Context<AdminEnv>, id: string | undefined, refused?: Page["refused"]) {
	const ctx = ctxOf(c);
	const services = await listServiceOptions(ctx);
	const filters = readFilters(c, services);
	const code = c.req.query("notice") ?? "";
	const notice = NOTICES.find((known) => known === code);
	const read = async (alertId: string) => {
		try {
			return await runOperation(alertOperations.read, ctx, { alertId });
		} catch (err) {
			if (!(err instanceof NotFoundError)) throw err;
			return null;
		}
	};
	// An alert's own page selects the tab the alert is in, whatever the address says.
	let detail = id ? await read(id) : null;
	if (id && !detail) return c.html(renderNotFound(filters), 404);
	const at = Math.floor(Date.now() / 1000);
	if (detail) filters.tab = tabOf(detail.state, isMuted(detail, at));
	const list = await runOperation(alertOperations.list, ctx, {
		serviceId: filters.service,
		tab: filters.tab,
		errorKind: filters.kind,
	});
	if (!id && list.rows[0]) {
		detail = await read(list.rows[0].id);
		if (!detail) return c.html(renderNotFound(filters), 404);
	}
	let done: Page["done"];
	const doneId = c.req.query("alert");
	if (
		!id &&
		doneId &&
		(notice === "acked" || notice === "resolved" || notice === "muted" || notice === "undosignin")
	) {
		const title = await alertTitle(ctx, doneId, notice === "undosignin" ? "resolved" : notice);
		if (title !== null) done = { id: doneId, title, notice };
	}
	return c.html(
		renderAlerts({
			done,
			filters,
			services,
			list,
			detail,
			handoff: detail ? await alertHandoff(ctx, detail.id) : undefined,
			demo: isDemo(c.env),
			prompt: detail ? agentPrompt(alertAnswer(detail, c.env)) : undefined,
			view: id ? "detail" : "list",
			quiet: list.rows.length || filters.kind ? null : await latestQuiet(ctx, filters.service),
			notice,
			refused,
			now: at,
		}),
		refused ? 400 : 200
	);
}

// The longest note, encoded as a form sends it, is nearly 20 KB.
for (const guard of formGuardsUpTo(64 * 1024)) alertPages.post("*", guard);

alertPages.get("/", (c) => show(c, undefined));
alertPages.get("/:id/emails/:messageId", demoEmail);
alertPages.get("/:id", (c) => show(c, c.req.param("id")));

const button =
	(operation: Operation<typeof alertOperations.ack.input, boolean>) =>
	(ctx: ServiceCtx, alertId: string) =>
		runOperation(operation, ctx, { alertId });

const PRESSES = {
	ack: button(alertOperations.ack),
	resolve: button(alertOperations.resolve),
	undo: button(alertOperations.undoResolve),
	unmute: button(alertOperations.unmute),
};

/** Runs one button's change, then says what came of it. */
async function press(
	c: Context<AdminEnv>,
	change: (ctx: ServiceCtx, id: string) => Promise<boolean>,
	then: (id: string, filters: Filters, changed: boolean) => string
) {
	const ctx = ctxOf(c);
	const id = c.req.param("id") ?? "";
	const filters = readFilters(c, await listServiceOptions(ctx));
	try {
		return c.redirect(then(id, filters, await change(ctx, id)), 303);
	} catch (err) {
		if (!(err instanceof NotFoundError)) throw err;
		return c.html(renderNotFound(filters), 404);
	}
}

/** To the list, which names the alert, or back to the alert if nothing changed. */
const toList =
	(done: DoneNotice, unchanged: Notice) => (id: string, filters: Filters, changed: boolean) =>
		changed ? listHref(filters, done, id) : alertHref(id, filters, unchanged);
const toAlert =
	(done: Notice, unchanged: Notice) => (id: string, filters: Filters, changed: boolean) =>
		alertHref(id, filters, changed ? done : unchanged);

// Access drops the POST when it sends someone to sign in, then brings them back here with GET.
async function lost(c: Context<AdminEnv>, notice: Notice = "signin") {
	const filters = readFilters(c, await listServiceOptions(ctxOf(c)));
	return c.redirect(alertHref(c.req.param("id") ?? "", filters, notice), 303);
}

alertPages.get("/:id/ack", (c) => lost(c));
alertPages.get("/:id/resolve", (c) => lost(c));
alertPages.get("/:id/mute", (c) => lost(c));
alertPages.get("/:id/unmute", (c) => lost(c));
alertPages.get("/:id/note", (c) => lost(c, "notesignin"));
alertPages.get("/:id/agent", (c) => lost(c));
// Undo is on the list, so that's where it can be pressed again.
alertPages.get("/:id/undo", async (c) => {
	const filters = readFilters(c, await listServiceOptions(ctxOf(c)));
	return c.redirect(listHref(filters, "undosignin", c.req.param("id")), 303);
});
alertPages.post("/:id/undo", (c) => press(c, PRESSES.undo, toAlert("undone", "notundone")));
alertPages.post("/:id/ack", (c) => press(c, PRESSES.ack, toList("acked", "unchanged")));
alertPages.post("/:id/resolve", (c) => press(c, PRESSES.resolve, toList("resolved", "unchanged")));
alertPages.post("/:id/unmute", (c) => press(c, PRESSES.unmute, toAlert("unmuted", "notmuted")));
alertPages.post("/:id/note", async (c) => {
	const id = c.req.param("id");
	const text = formText(await c.req.parseBody(), "text");
	try {
		return await press(
			c,
			async (ctx, alertId) => {
				await runOperation(alertOperations.note, ctx, { alertId, text });
				return true;
			},
			toAlert("noted", "noted")
		);
	} catch (err) {
		if (!(err instanceof ValidationError)) throw err;
		return show(c, id, { text, problem: { message: err.issues[0].message } });
	}
});
alertPages.post("/:id/mute", async (c) => {
	const chosen = formText(await c.req.parseBody(), "for");
	const length = MUTE_LENGTHS.find(({ id }) => id === chosen);
	if (!length) return c.text("Choose how long to mute the alert for", 400);
	return press(
		c,
		(ctx, alertId) => runOperation(alertOperations.mute, ctx, { alertId, for: length.id }),
		toList("muted", "stillmuted")
	);
});
alertPages.post("/:id/agent", (c) =>
	press(
		c,
		async (ctx, alertId) => {
			const sent = runOperation(handoffOperations.send, ctx, { alertId });
			// A second press makes the browser drop the first request, which must still finish.
			c.executionCtx.waitUntil(sent.catch(() => {}));
			await sent;
			return true;
		},
		(id, filters) => alertHref(id, filters)
	)
);
