import type { Context } from "hono";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { secureHeaders } from "hono/secure-headers";
import { DEFAULT_ORG_ID, type IncidentState } from "../db/schema";
import { NotFoundError } from "../services/errors";
import {
	type AlertEmail,
	type AlertRow,
	getAlert,
	listAlerts,
	listServiceOptions,
} from "../services/incidents";
import type { AdminEnv } from "./access";

type Content = ReturnType<typeof html>;
type Detail = Awaited<ReturnType<typeof getAlert>>;
type Listing = Awaited<ReturnType<typeof listAlerts>>;

interface Service {
	id: string;
	name: string;
}

interface Filters {
	state: "open" | "resolved" | "all";
	service: string | null;
}

interface Page {
	filters: Filters;
	services: Service[];
	list: Listing;
	detail: Detail | null;
	view: "list" | "detail";
}

const FONT = "/fonts/gabarito-latin-wght-normal.woff2";
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const STATE_WORDS: Record<IncidentState, string> = {
	observing: "Observing",
	open: "Open",
	acked: "Acknowledged",
	regressed: "Back again",
	resolved: "Resolved",
	expired: "Expired",
};

const TRANSITION_WORDS: Record<string, string> = {
	open: "New",
	still_firing: "Still failing",
	regressed: "Back again",
	resolved: "Resolved",
};

const FILTER_LINKS = [
	["open", "Open"],
	["resolved", "Resolved"],
	["all", "All"],
] as const;

const css = raw(`
:root { color-scheme: light dark; --page: #fff; --ink: #43271c; --focus: #43271c; }
@media (prefers-color-scheme: dark) { :root { --page: #2a1811; --ink: #f4e9dc; --focus: #f4d320; } }
* { border-radius: 0; box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.5 Gabarito, 'Trebuchet MS', sans-serif; overflow-wrap: anywhere; }
a { color: inherit; }
a:focus-visible, select:focus-visible, button:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.wrap { max-width: 1160px; margin: 0 auto; padding: 0 16px; }
header { background: #f4d320; color: #43271c; --focus: #43271c; }
header .wrap { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px 24px; padding-top: 24px; padding-bottom: 24px; }
h1 { margin: 0; color: #c4122f; font-weight: 800; font-size: 42px; line-height: 1; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.filters form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
.ctl { display: inline-flex; align-items: center; min-height: 44px; padding: 0 16px; border: 2px solid #43271c; background: transparent; color: #43271c; font: inherit; font-size: 16px; font-weight: 700; text-decoration: none; cursor: pointer; }
button.ctl { background: #c4122f; color: #fff; }
.ctl[aria-current] { background: #43271c; color: #f4d320; }
select.ctl { background: #fff; font-weight: 400; cursor: auto; }
label { font-weight: 700; }
.skip { position: absolute; left: 8px; top: -100px; z-index: 1; padding: 12px 16px; background: #43271c; color: #f4d320; font-weight: 700; }
.skip:focus { top: 8px; }
main:focus { outline: none; }
main.wrap { padding-top: 24px; padding-bottom: 32px; }
.note { margin: 0 0 24px; }
h2 { margin: 0 0 12px; font-size: 24px; line-height: 1.2; font-weight: 800; }
h3 { margin: 24px 0 8px; font-size: 20px; line-height: 1.2; font-weight: 800; }
.group { margin-bottom: 32px; }
ul, ol { list-style: none; margin: 0; padding: 0; }
.list li { margin-bottom: 10px; }
.row { --row: #f4d320; display: block; min-height: 44px; padding: 16px; background: var(--row); color: #43271c; text-decoration: none; }
.row.over { --row: #eee5d8; }
.row[aria-current="true"] { box-shadow: inset 0 0 0 3px var(--row), inset 0 0 0 6px #43271c; }
.row .t { display: block; font-size: 20px; font-weight: 800; line-height: 1.2; }
.row.over .t { font-size: 18px; }
.meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; }
.back { display: inline-flex; align-items: center; min-height: 44px; margin-bottom: 8px; }
.detail h2 { font-size: 28px; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 0; }
dt { font-weight: 700; }
dd { margin: 0; }
pre { margin: 8px 0 0; padding: 12px; background: #fdf4bd; color: #43271c; font: 14px/1.4 Consolas, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
.emails li { padding: 8px 0; border-top: 1px solid currentColor; }
.emails span { display: block; }
[data-view="list"] .detail, [data-view="detail"] .list { display: none; }
[data-view="list"] .row[aria-current="true"] { box-shadow: none; }
@media (min-width: 900px) {
	.wrap { padding: 0 32px; }
	header .wrap { padding-top: 32px; padding-bottom: 32px; }
	h1 { font-size: 64px; }
	.filters { justify-content: flex-end; }
	.row .t { font-size: 24px; }
	.row.over .t { font-size: 18px; }
	.cols { display: flex; align-items: flex-start; gap: 32px; }
	.list, [data-view] .list { display: block; flex: 1 1 560px; min-width: 0; }
	.detail, [data-view] .detail { display: block; flex: 1 1 460px; min-width: 0; }
	[data-view="list"] .row[aria-current="true"] { box-shadow: inset 0 0 0 3px var(--row), inset 0 0 0 6px #43271c; }
	.back { display: none; }
}
`);

const formatTime = (sec: number) => {
	const d = new Date(sec * 1000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

const time = (sec: number) =>
	html`<time datetime="${new Date(sec * 1000).toISOString()}">${formatTime(sec)}</time>`;

const plural = (n: number, noun: string) =>
	`${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

function query({ state, service }: Filters): string {
	const params = new URLSearchParams();
	if (state !== "all") params.set("state", state);
	if (service) params.set("service", service);
	const text = params.toString();
	return text ? `?${text}` : "";
}

const listHref = (filters: Filters) => `/admin/alerts${query(filters)}`;
const alertHref = (id: string, filters: Filters) =>
	`/admin/alerts/${encodeURIComponent(id)}${query(filters)}`;

const shell = (
	title: string,
	headerExtra: Content | "",
	view: string,
	content: Content
) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - Flarebell</title>
<link rel="preload" href="${FONT}" as="font" type="font/woff2" crossorigin>
<style>
@font-face { font-family: Gabarito; src: url("${raw(FONT)}") format("woff2"); font-weight: 100 900; font-display: swap; }
${css}
</style>
</head>
<body>
<a class="skip" href="#alerts">Skip to alerts</a>
<header>
<div class="wrap">
<h1>${title}</h1>
${headerExtra}
</div>
</header>
<main class="wrap" id="alerts" tabindex="-1" data-view="${view}">
${content}
</main>
</body>
</html>`;

function filterControls({ filters, services }: Pick<Page, "filters" | "services">): Content {
	const links = FILTER_LINKS.map(
		([state, label]) =>
			html`<a class="ctl" href="${listHref({ ...filters, state })}"${
				filters.state === state ? raw(' aria-current="page"') : ""
			}>${label}</a>`
	);
	const options = services.map(
		({ id, name }) =>
			html`<option value="${id}"${filters.service === id ? raw(" selected") : ""}>${name}</option>`
	);
	return html`<nav class="filters" aria-label="Filter alerts">
${links}
<form method="get" action="/admin/alerts">
${filters.state === "all" ? "" : html`<input type="hidden" name="state" value="${filters.state}">`}
<label for="service">Service</label>
<select class="ctl" id="service" name="service">
<option value="">All services</option>
${options}
</select>
<button class="ctl" type="submit">Apply</button>
</form>
</nav>`;
}

const heading = (open: number) => (open === 0 ? "No alerts open" : `${plural(open, "alert")} open`);

function row(alert: AlertRow, filters: Filters, chosen: string | undefined): Content {
	const over = alert.state === "resolved";
	const service =
		alert.environment === "production" ? alert.service : `${alert.service} (${alert.environment})`;
	return html`<li><a class="row${over ? " over" : ""}" href="${alertHref(alert.id, filters)}"${
		alert.id === chosen ? raw(' aria-current="true"') : ""
	}>
<span class="t">${alert.title}</span>
<span class="meta">
<span>${STATE_WORDS[alert.state]}</span>
<span>${service}</span>
<span>${plural(alert.count, "error")}</span>
<span>First seen ${time(alert.first_seen_at)}</span>
<span>Last seen ${time(alert.last_seen_at)}</span>
<span>${plural(alert.emails, "email")} sent</span>
</span>
</a></li>`;
}

function group(
	name: string,
	rows: AlertRow[],
	total: number,
	filters: Filters,
	chosen: string | undefined
): Content {
	const more =
		total > rows.length
			? html`<p>Showing the ${rows.length} most recently seen of ${total.toLocaleString("en-US")}.</p>`
			: "";
	return html`<section class="group" aria-label="${name} alerts">
<h2>${name}</h2>
${more}
<ul>
${rows.map((alert) => row(alert, filters, chosen))}
</ul>
</section>`;
}

function emptyList({ filters }: Page): Content {
	if (filters.state === "all" && !filters.service) {
		return html`<p>There are no alerts yet. Alerts appear here once a connected app starts failing.</p>`;
	}
	return html`<p>No alerts match these filters. <a href="/admin/alerts">Clear the filters</a> to see every alert.</p>`;
}

const EMAIL_RESULT = (email: AlertEmail): Content | string =>
	({
		sent: "Sent",
		failed: html`Failed${email.error ? html`: ${email.error}` : ""}`,
		capped: "Held back by the hourly limit",
	})[email.status];

function sampleBlock(sample: Detail["sample"]): Content {
	if (!sample) {
		return html`<p>Samples are kept for 30 days and this one has gone.</p>`;
	}
	if (!sample.error) {
		const where = sample.route ?? sample.path;
		return html`<p>No error was captured. The request was <strong>${sample.method}${where ? ` ${where}` : ""}</strong> and it returned status ${sample.status}.</p>`;
	}
	const { name, message, stack } = sample.error;
	return html`<p><strong>${name}: ${message}</strong></p>${stack ? html`<pre>${stack}</pre>` : ""}`;
}

function details(detail: Detail, filters: Filters): Content {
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
	return html`<section class="detail" aria-labelledby="detail-title">
<a class="back" href="${listHref(filters)}">All alerts</a>
<h2 id="detail-title">${detail.title}</h2>
<dl>
<dt>Service</dt><dd>${service}</dd>
<dt>State</dt><dd>${STATE_WORDS[detail.state]}</dd>
<dt>Errors</dt><dd>${detail.count.toLocaleString("en-US")}</dd>
<dt>First seen</dt><dd>${time(detail.first_seen_at)}</dd>
<dt>Last seen</dt><dd>${time(detail.last_seen_at)}</dd>
${detail.first_seen_version ? html`<dt>First seen on version</dt><dd>${detail.first_seen_version}</dd>` : ""}
</dl>
<h3>Error</h3>
${sampleBlock(detail.sample)}
<h3>Emails sent</h3>
${emails}
</section>`;
}

export function renderAlerts(page: Page): Content {
	const { filters, list, detail, view } = page;
	const chosen = detail?.id;
	const showOpen = filters.state !== "resolved";
	const showOver = filters.state !== "open";
	const groups = [
		showOpen && list.open.length > 0
			? group("Open", list.open, list.openTotal, filters, chosen)
			: "",
		showOver && list.over.length > 0
			? group("Resolved", list.over, list.overTotal, filters, chosen)
			: "",
	];
	const empty = groups.every((g) => g === "");
	return shell(
		heading(list.openTotal),
		filterControls(page),
		view,
		html`<p class="note">All times are in UTC.</p>
<div class="cols">
<div class="list">
${empty ? emptyList(page) : groups}
</div>
${detail ? details(detail, filters) : ""}
</div>`
	);
}

export function renderNotFound(filters: Filters): Content {
	return shell(
		"Alert not found",
		"",
		"list",
		html`<p>This alert doesn't exist, or it hasn't sent any emails. <a href="${listHref(filters)}">Back to all alerts</a></p>`
	);
}

export const alertPages = new Hono<AdminEnv>();

alertPages.use(
	secureHeaders({
		contentSecurityPolicy: {
			defaultSrc: ["'none'"],
			styleSrc: ["'unsafe-inline'"],
			fontSrc: ["'self'"],
			formAction: ["'self'"],
			frameAncestors: ["'none'"],
			baseUri: ["'none'"],
		},
		referrerPolicy: "same-origin",
	}),
	async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
	}
);

async function show(c: Context<AdminEnv>, id: string | undefined) {
	const ctx = { env: c.env, orgId: DEFAULT_ORG_ID, actor: c.get("actor") };
	const services = await listServiceOptions(ctx);
	const { state, service } = c.req.query();
	const filters: Filters = {
		state: state === "open" || state === "resolved" ? state : "all",
		service: services.find((s) => s.id === service)?.id ?? null,
	};
	const list = await listAlerts(ctx, filters.service);
	const first = filters.state === "resolved" ? list.over[0] : (list.open[0] ?? list.over[0]);
	const target = id ?? (filters.state === "open" ? list.open[0]?.id : first?.id);
	let detail: Detail | null = null;
	if (target) {
		try {
			detail = await getAlert(ctx, target);
		} catch (err) {
			if (!(err instanceof NotFoundError)) throw err;
			return c.html(renderNotFound(filters), 404);
		}
	}
	return c.html(renderAlerts({ filters, services, list, detail, view: id ? "detail" : "list" }));
}

alertPages.get("/", (c) => show(c, undefined));
alertPages.get("/:id", (c) => show(c, c.req.param("id")));
