import type { Context } from "hono";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { DEFAULT_ORG_ID, type IncidentState } from "../db/schema";
import { DEFAULT_RULE } from "../rules-cache";
import { NotFoundError } from "../services/errors";
import {
	ALERT_TABS,
	type AlertActivity,
	type AlertEmail,
	type AlertRow,
	type AlertTab,
	acknowledgeAlert,
	getAlert,
	listAlerts,
	listServiceOptions,
	resolveAlert,
	tabOf,
} from "../services/incidents";
import type { AdminEnv } from "./access";
import { ago, type Content, duration, formGuards, pageHeaders, shell, time } from "./layout";

type Detail = Awaited<ReturnType<typeof getAlert>>;
type Listing = Awaited<ReturnType<typeof listAlerts>>;

interface Service {
	id: string;
	name: string;
}

interface Filters {
	tab: AlertTab;
	service: string | null;
}

type Notice = "acked" | "resolved" | "unchanged" | "signin";

const NOTICES: readonly string[] = ["acked", "resolved", "unchanged", "signin"];

interface Page {
	filters: Filters;
	services: Service[];
	list: Listing;
	detail: Detail | null;
	view: "list" | "detail";
	notice?: Notice;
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
	return alert.resolved_by ? `Resolved by ${alert.resolved_by}` : "Went quiet";
}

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
.detail h2 { font-size: 28px; }
.detail dl + .notice { margin-top: 16px; }
.emails li { padding: 8px 0; border-top: 1px solid currentColor; }
.emails span { display: block; }
.activity li { padding: 8px 0; border-top: 1px solid currentColor; }
[data-view="list"] .detail, [data-view="detail"] .list { display: none; }
[data-view="list"] .row[aria-current="true"] { box-shadow: none; }
@media (min-width: 900px) {
	.row .t { font-size: 24px; }
	.cols { display: flex; align-items: flex-start; gap: 32px; }
	.list, [data-view] .list { display: block; flex: 1 1 560px; min-width: 0; }
	.detail, [data-view] .detail { display: block; flex: 1 1 460px; min-width: 0; }
	[data-view="list"] .row[aria-current="true"] { box-shadow: inset 0 0 0 3px var(--row), inset 0 0 0 6px var(--fg); }
	.back { display: none; }
	.filters.own { display: flex; }
}
`);

const plural = (n: number, noun: string) =>
	`${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

function query({ tab, service }: Filters, notice?: Notice): string {
	const params = new URLSearchParams();
	if (tab !== "review") params.set("state", tab);
	if (service) params.set("service", service);
	if (notice) params.set("notice", notice);
	const text = params.toString();
	return text ? `?${text}` : "";
}

const listHref = (filters: Filters) => `/admin/alerts${query(filters)}`;
const alertHref = (id: string, filters: Filters, notice?: Notice) =>
	`/admin/alerts/${encodeURIComponent(id)}${query(filters, notice)}`;
const actionHref = (id: string, action: "ack" | "resolve", filters: Filters) =>
	`/admin/alerts/${encodeURIComponent(id)}/${action}${query(filters)}`;

const frame = (title: string, headerExtra: Content | "", view: string, content: Content) =>
	shell({
		title,
		active: "alerts",
		skip: { id: "alerts", label: "Skip to alerts" },
		view,
		headerExtra,
		css,
		content,
	});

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
<button class="ctl" type="submit">Apply</button>
</form>
</nav>`;
}

const heading = (toReview: number) =>
	toReview === 0 ? "Nothing to review" : `${plural(toReview, "alert")} to review`;

// The list's last seen times can be this far behind, so a shorter resolve time can't be judged.
const LIST_LAG_MIN = 10;

export function failingNow(
	alert: Pick<AlertRow, "state" | "last_seen_at" | "resolve_after_min">,
	now: number
): boolean {
	const within = Math.max(alert.resolve_after_min ?? DEFAULT_RULE.resolveAfterMin, LIST_LAG_MIN);
	return tabOf(alert.state) !== "resolved" && now - alert.last_seen_at < within * 60;
}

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
	return html`<li><a class="row${failing ? "" : " pale"}" href="${alertHref(alert.id, filters)}"${
		alert.id === chosen ? raw(' aria-current="true"') : ""
	}>
<span class="t">${alert.title}</span>
${alert.error_message ? html`<span class="msg">${alert.error_message}</span>` : ""}
<span class="meta">
${status}
${alert.state === "regressed" ? html`<span class="state">${STATE_WORDS.regressed}</span>` : ""}
${
	alert.emails === 0 && alert.sends && !alert.confirmed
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
};

function emptyList({ filters, services, list }: Page): Content {
	const app = services.find((s) => s.id === filters.service);
	if (app) {
		return html`<p>${EMPTY_TAB[filters.tab](` for ${app.name}`)} <a href="${listHref({ ...filters, service: null })}">Show all apps</a></p>`;
	}
	if (Object.values(list.counts).every((count) => count === 0)) {
		return html`<p>There are no alerts yet. Alerts appear here once a connected app starts failing.${
			services.length === 0
				? html` <a href="/admin/apps/new">Connect an app</a> to get started.`
				: ""
		}</p>`;
	}
	return html`<p>${EMPTY_TAB[filters.tab]("")}</p>`;
}

const EMAIL_RESULT = (email: AlertEmail): Content | string => {
	if (email.summary_id?.startsWith("catchup:")) return "Sent in a catch-up email";
	if (email.missed_since !== null && email.summary_id === null) return "Waiting to be sent";
	return {
		sent: "Sent",
		failed: html`Failed${email.error ? html`: ${email.error}` : ""}`,
		capped: "Held back by the hourly limit",
	}[email.status];
};

function sampleBlock(sample: Detail["sample"]): Content {
	if (!sample) {
		return html`<p>There is no sample of this error to show. It was deleted or couldn't be saved.</p>`;
	}
	if (!sample.error) {
		const where = sample.route ?? sample.path;
		return html`<p>No error was captured. The request was <strong>${sample.method}${where ? ` ${where}` : ""}</strong> and it returned status ${sample.status}.</p>`;
	}
	const { name, message, stack } = sample.error;
	return html`<p><strong>${name}: ${message}</strong></p>${stack ? html`<pre>${stack}</pre>` : ""}`;
}

const ACTIVITY_WORDS: Record<AlertActivity["action"], string> = {
	"incident.ack": "Acknowledged",
	"incident.resolve": "Marked as resolved",
};

function noticeText(detail: Detail, notice: Notice | undefined): string | undefined {
	if (notice === "acked" && detail.state === "acked") {
		return canEmail(detail)
			? "Acknowledged. Reminder emails will come less often."
			: "Acknowledged.";
	}
	if (notice === "resolved" && detail.state === "resolved") return "Marked as resolved.";
	if (notice === "signin") {
		return "Nothing was changed. If you pressed a button and then had to sign in again, press it again if it's still here.";
	}
	if (notice === "unchanged" && (detail.state === "acked" || detail.state === "resolved")) {
		return `Nothing changed. This alert was already ${STATE_WORDS[detail.state].toLowerCase()}.`;
	}
}

function actionForm(
	detail: Detail,
	filters: Filters,
	action: "ack" | "resolve",
	label: string,
	hint: string
): Content {
	return html`<form class="act" method="post" action="${actionHref(detail.id, action, filters)}">
<button class="ctl" type="submit" aria-describedby="${action}-hint">${label}</button>
<p id="${action}-hint">${hint}</p>
</form>`;
}

const canEmail = (detail: Detail) => Boolean(detail.sends && detail.confirmed);

function reach(detail: Detail): Content | "" {
	if (detail.emails.length > 0) return "";
	if (!detail.sends) {
		return html`<p>Emails aren't sent for ${detail.environment}, as this app is set up.</p>`;
	}
	if (detail.confirmed) return "";
	return html`<div class="notice"><p><strong>Nobody was emailed:</strong> no one on this app's team has confirmed their address. <a href="/admin/apps/${encodeURIComponent(detail.service_id)}">See the app's page</a></p></div>`;
}

function actions(detail: Detail, filters: Filters): Content | "" {
	const firing = detail.state === "open" || detail.state === "regressed";
	const byItself = detail.autoResolve
		? " The alert still resolves by itself when the error stops"
		: "";
	if (!firing && detail.state !== "acked") return "";
	return html`<h3>Actions</h3>
${
	firing
		? actionForm(
				detail,
				filters,
				"ack",
				"Acknowledge",
				canEmail(detail)
					? `Reminder emails come less often, the next one at least an hour from now.${byItself && `${byItself}, and sends the usual email.`}`
					: `Records that you've seen it.${byItself && `${byItself}.`}`
			)
		: ""
}
${actionForm(
	detail,
	filters,
	"resolve",
	"Mark as resolved",
	canEmail(detail)
		? "Ends the alert now without sending an email. If the error comes back, a new alert is sent."
		: "Ends the alert now. If the error comes back, the alert reopens."
)}`;
}

function activity(detail: Detail): Content | "" {
	if (detail.activity.length === 0) return "";
	return html`<h3>Activity</h3>
<ul class="activity">
${detail.activity.map(
	(entry) => html`<li>${ACTIVITY_WORDS[entry.action]} by ${entry.actor}, ${time(entry.at)}</li>`
)}
</ul>`;
}

function details(
	detail: Detail,
	filters: Filters,
	notice: Notice | undefined,
	ownPage: boolean
): Content {
	const noticeLine = noticeText(detail, notice);
	const service =
		detail.environment === "production"
			? detail.service
			: `${detail.service} (${detail.environment})`;
	const emails = detail.emails.length
		? html`<ol class="emails">
${detail.emails.map(
	(email) => html`<li>
<span><strong>${TRANSITION_WORDS[email.transition] ?? email.transition}</strong> ${time(email.sent_at)}</span>
<span>To ${email.recipient}</span>
<span>${EMAIL_RESULT(email)}</span>
</li>`
)}
</ol>`
		: html`<p>No emails have been sent about this alert.</p>`;
	return html`<section class="detail"${ownPage ? "" : raw(' aria-labelledby="detail-title"')}>
${noticeLine ? html`<div class="notice" role="status"><p>${noticeLine}</p></div>` : ""}
<a class="back" href="${listHref(filters)}">All alerts</a>
${ownPage ? "" : html`<h2 id="detail-title">${detail.title}</h2>`}
<dl>
<dt>Service</dt><dd>${service}</dd>
<dt>State</dt><dd>${stateWords(detail)}</dd>
<dt>Errors</dt><dd>${detail.count.toLocaleString("en-US")}</dd>
${detail.total > detail.count ? html`<dt>Errors since first seen</dt><dd>${detail.total.toLocaleString("en-US")}</dd>` : ""}
<dt>First seen</dt><dd>${time(detail.first_seen_at)}</dd>
<dt>Last seen</dt><dd>${time(detail.last_seen_at)}</dd>
${detail.first_seen_version ? html`<dt>First seen on version</dt><dd>${detail.first_seen_version}</dd>` : ""}
<dt>Fingerprint</dt><dd>${detail.app_fingerprint ?? detail.fingerprint}</dd>
</dl>
${detail.behind ? html`<p>These numbers can be a few minutes old.</p>` : ""}
${reach(detail)}
${actions(detail, filters)}
<h3>Error</h3>
${sampleBlock(detail.sample)}
<h3>Emails sent</h3>
${emails}
${activity(detail)}
</section>`;
}

export function renderAlerts(page: Page): Content {
	const { filters, list, detail, view, notice } = page;
	const chosen = detail?.id;
	const ownPage = view === "detail" && detail !== null;
	return frame(
		ownPage ? detail.title : heading(list.counts.review),
		filterControls(page, ownPage),
		view,
		html`<p class="note">All times are in UTC.${
			ownPage ? "" : " Counts and last seen times in the list can be a few minutes behind."
		}</p>
<div class="cols">
<div class="list">
${list.rows.length === 0 ? emptyList(page) : alertList(page, chosen)}
</div>
${detail ? details(detail, filters, notice, ownPage) : ""}
</div>`
	);
}

export function renderNotFound(filters: Filters): Content {
	return frame(
		"Alert not found",
		"",
		"list",
		html`<p>This alert doesn't exist, or it hasn't sent any emails. <a href="${listHref(filters)}">Back to all alerts</a></p>`
	);
}

export const alertPages = new Hono<AdminEnv>();

alertPages.use(...pageHeaders);

const ctxOf = (c: Context<AdminEnv>) => ({
	env: c.env,
	orgId: DEFAULT_ORG_ID,
	actor: c.get("actor"),
});

function readFilters(c: Context<AdminEnv>, services: Service[]): Filters {
	const { state, service } = c.req.query();
	return {
		tab: ALERT_TABS.find((t) => t.id === state)?.id ?? "review",
		service: services.find((s) => s.id === service)?.id ?? null,
	};
}

async function show(c: Context<AdminEnv>, id: string | undefined) {
	const ctx = ctxOf(c);
	const services = await listServiceOptions(ctx);
	const filters = readFilters(c, services);
	const code = c.req.query("notice") ?? "";
	const notice = NOTICES.includes(code) ? (code as Notice) : undefined;
	const read = async (alertId: string) => {
		try {
			return await getAlert(ctx, alertId);
		} catch (err) {
			if (!(err instanceof NotFoundError)) throw err;
			return null;
		}
	};
	// An alert's own page selects the tab the alert is in, whatever the address says.
	let detail = id ? await read(id) : null;
	if (id && !detail) return c.html(renderNotFound(filters), 404);
	if (detail) filters.tab = tabOf(detail.state);
	const list = await listAlerts(ctx, filters.service, filters.tab);
	if (!id && list.rows[0]) {
		detail = await read(list.rows[0].id);
		if (!detail) return c.html(renderNotFound(filters), 404);
	}
	return c.html(
		renderAlerts({
			filters,
			services,
			list,
			detail,
			view: id ? "detail" : "list",
			notice,
			now: Math.floor(Date.now() / 1000),
		})
	);
}

for (const guard of formGuards) alertPages.post("*", guard);

alertPages.get("/", (c) => show(c, undefined));
alertPages.get("/:id", (c) => show(c, c.req.param("id")));

async function press(c: Context<AdminEnv>, action: "ack" | "resolve") {
	const ctx = ctxOf(c);
	const id = c.req.param("id") ?? "";
	const filters = readFilters(c, await listServiceOptions(ctx));
	try {
		const changed = await (action === "ack" ? acknowledgeAlert : resolveAlert)(ctx, id);
		const done = action === "ack" ? "acked" : "resolved";
		return c.redirect(alertHref(id, filters, changed ? done : "unchanged"), 303);
	} catch (err) {
		if (!(err instanceof NotFoundError)) throw err;
		return c.html(renderNotFound(filters), 404);
	}
}

// Access drops the POST when it sends someone to sign in, then brings them back here with GET.
async function lost(c: Context<AdminEnv>) {
	const filters = readFilters(c, await listServiceOptions(ctxOf(c)));
	return c.redirect(alertHref(c.req.param("id") ?? "", filters, "signin"), 303);
}

alertPages.get("/:id/ack", lost);
alertPages.get("/:id/resolve", lost);
alertPages.post("/:id/ack", (c) => press(c, "ack"));
alertPages.post("/:id/resolve", (c) => press(c, "resolve"));
