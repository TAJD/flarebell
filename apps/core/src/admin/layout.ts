import type { MiddlewareHandler } from "hono";
import { bodyLimit } from "hono/body-limit";
import { csrf } from "hono/csrf";
import { html, raw } from "hono/html";
import type { HTTPException } from "hono/http-exception";
import { secureHeaders } from "hono/secure-headers";

export type Content = ReturnType<typeof html>;

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const formatTime = (sec: number) => {
	const d = new Date(sec * 1000);
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}, ${pad(d.getUTCHours())}:${pad(d.getUTCMinutes())}`;
};

export const time = (sec: number) =>
	html`<time datetime="${new Date(sec * 1000).toISOString()}">${formatTime(sec)}</time>`;

const counted = (n: number, unit: string) => `${n} ${unit}${n === 1 ? "" : "s"}`;

/** A length of time in its largest whole unit, with hours up to two days. */
export function duration(sec: number): string {
	const min = Math.floor(sec / 60);
	if (min < 60) return counted(min, "minute");
	const hours = Math.floor(min / 60);
	return hours < 48 ? counted(hours, "hour") : counted(Math.floor(hours / 24), "day");
}

/** Two moments, the second without its date when it is the same day. */
export function timeSpan(from: number, to: number): Content {
	const [start, end] = [formatTime(from), formatTime(to)];
	const [day, clock] = end.split(", ");
	return html`${time(from)} to <time datetime="${new Date(to * 1000).toISOString()}">${
		start.startsWith(`${day},`) ? clock : end
	}</time>`;
}

export const ago = (sec: number, now: number) =>
	html`<time datetime="${new Date(sec * 1000).toISOString()}" title="${formatTime(sec)} UTC">${
		now - sec < 60 ? "just now" : `${duration(now - sec)} ago`
	}</time>`;

export const FONT = "/fonts/gabarito-latin-wght-normal.woff2";

/** Pages run no script but the ones named here, by hash. */
export const pageHeadersWith = (...scripts: string[]): MiddlewareHandler[] => [
	secureHeaders({
		contentSecurityPolicy: {
			defaultSrc: ["'none'"],
			...(scripts.length ? { scriptSrc: scripts } : {}),
			styleSrc: ["'unsafe-inline'"],
			fontSrc: ["'self'"],
			imgSrc: ["'self'"],
			formAction: ["'self'"],
			frameAncestors: ["'none'"],
			baseUri: ["'none'"],
		},
		referrerPolicy: "same-origin",
	}),
	async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
	},
];

export const pageHeaders = pageHeadersWith();

const sameOrigin = csrf({ secFetchSite: () => false });

export const formGuardsUpTo = (maxSize: number): MiddlewareHandler[] => [
	async (c, next) => {
		try {
			return await sameOrigin(c, next);
		} catch (err) {
			return (err as HTTPException).getResponse();
		}
	},
	async (c, next) => {
		const type = c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase();
		if (type !== "application/x-www-form-urlencoded") {
			return c.text("Send the form as application/x-www-form-urlencoded", 415);
		}
		await next();
	},
	bodyLimit({ maxSize, onError: (c) => c.text("The form is too large", 413) }),
];

export const formGuards = formGuardsUpTo(16 * 1024);

const css = raw(`
:root { color-scheme: light dark; --page: #fff; --ink: #43271c; --focus: #43271c; --err: #c4122f; }
@media (prefers-color-scheme: dark) { :root { --page: #2a1811; --ink: #f4e9dc; --focus: #f4d320; --err: #ff9aa5; } }
* { border-radius: 0; box-sizing: border-box; }
body { margin: 0; background: var(--page); color: var(--ink); font: 16px/1.5 Gabarito, 'Trebuchet MS', sans-serif; overflow-wrap: anywhere; }
a { color: inherit; }
:focus-visible { outline: 3px solid var(--focus); outline-offset: 3px; }
.wrap { max-width: 1160px; margin: 0 auto; padding: 0 16px; }
header { background: #f4d320; color: #43271c; --focus: #43271c; }
header .wrap { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 16px 24px; padding-top: 16px; padding-bottom: 24px; }
.bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px 16px; flex: 1 0 100%; }
.bar nav { display: flex; flex-wrap: wrap; gap: 8px; }
.lead { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 20px; }
.brand { display: inline-flex; align-items: center; gap: 8px; font-size: 22px; font-weight: 800; }
.brand img { display: block; }
h1 { margin: 0; color: #c4122f; font-weight: 800; font-size: 42px; line-height: 1; }
.filters { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
.filters form { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0; }
.ctl, .btn { display: inline-flex; align-items: center; min-height: 44px; padding: 0 16px; border: 2px solid #43271c; background: transparent; color: #43271c; font: inherit; font-size: 16px; font-weight: 700; text-decoration: none; cursor: pointer; }
.btn { border-color: #c4122f; background: #c4122f; color: #fff; }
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
ul, ol { list-style: none; margin: 0; padding: 0; }
dl { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 4px 16px; margin: 0; }
dt { font-weight: 700; }
dd { margin: 0; }
pre { margin: 8px 0 0; padding: 12px; background: #fdf4bd; color: #43271c; font: 14px/1.4 Consolas, Menlo, monospace; white-space: pre-wrap; overflow-wrap: anywhere; }
form.stack { max-width: 40rem; }
fieldset { min-width: 0; margin: 0 0 24px; padding: 0; border: 0; }
.field { margin: 0 0 24px; }
legend { padding: 0; font-weight: 700; }
.field > label, legend { display: block; margin-bottom: 4px; }
.hint { margin: 0 0 8px; }
.err { margin: 0 0 8px; color: var(--err); font-weight: 700; }
.field input, .field select, .field textarea { display: block; width: 100%; max-width: 36rem; min-height: 44px; padding: 8px 12px; border: 2px solid #43271c; background: #fff; color: #43271c; font: inherit; font-size: 16px; }
.field textarea { min-height: 160px; font-family: Consolas, Menlo, monospace; font-size: 14px; }
.field [aria-invalid="true"] { border-color: var(--err); }
.choice { display: flex; align-items: center; gap: 12px; min-height: 44px; font-weight: 400; }
.choice input { flex: none; width: 24px; height: 24px; margin: 0; accent-color: #c4122f; }
.actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 24px; }
.actions a { display: inline-flex; align-items: center; min-height: 44px; }
.summary { max-width: 40rem; margin: 0 0 24px; padding: 16px; border: 3px solid var(--err); }
.summary h2 { color: var(--err); }
.summary li { margin-bottom: 4px; }
.summary a { display: inline-flex; align-items: center; min-height: 44px; }
.apps li { margin-bottom: 10px; }
.app { display: block; min-height: 44px; padding: 16px; background: #f4d320; color: #43271c; text-decoration: none; }
.app .t { display: block; font-size: 20px; font-weight: 800; line-height: 1.2; }
.app .meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; }
.problem { padding: 0 8px; background: #c4122f; color: #fff; }
.steps > li { margin-bottom: 24px; }
.link { display: inline-flex; align-items: center; min-height: 44px; }
.notice { max-width: 40rem; margin: 0 0 24px; padding: 16px; background: #fdf4bd; color: #43271c; --focus: #43271c; }
.notice > :first-child { margin-top: 0; }
.notice > :last-child { margin-bottom: 0; }
.fault { background: #c4122f; color: #fff; --focus: #fff; }
.fault .wrap { padding-top: 12px; padding-bottom: 4px; }
.fault p { margin: 0 0 4px; }
.act { margin: 0 0 16px; }
.act .ctl { border-color: var(--ink); color: var(--ink); }
.act p { margin: 8px 0 0; }
.sr, .word { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
@media (min-width: 481px) { .word { all: unset; } }
@media (max-width: 480px) {
	.lead { column-gap: 12px; }
	.bar nav { gap: 4px; }
	.bar nav .ctl { padding: 0 8px; }
}
@media (min-width: 900px) {
	.wrap { padding: 0 32px; }
	header .wrap { padding-top: 24px; padding-bottom: 32px; }
	h1 { font-size: 64px; }
	.filters { justify-content: flex-end; }
}
`);

export interface ShellOptions {
	title: string;
	active?: "alerts" | "apps" | "teams" | "status";
	button?: boolean;
	/** `inside` when the target is part of the content, not the whole of it. */
	skip?: { id: string; label: string; inside?: boolean };
	/** False when the content has the page's h1. */
	heading?: boolean;
	view?: string;
	headerExtra?: Content | "";
	css: Content;
	content: Content;
}

const current = (active: ShellOptions["active"], page: ShellOptions["active"]) =>
	active === page ? raw(' aria-current="page"') : "";

export const shell = ({
	title,
	active,
	button = false,
	skip = { id: "content", label: "Skip to content" },
	heading = true,
	view,
	headerExtra = "",
	css: pageCss,
	content,
}: ShellOptions) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} - Flarebell</title>
<link rel="icon" href="/favicon.svg" type="image/svg+xml">
<link rel="preload" href="${FONT}" as="font" type="font/woff2" crossorigin>
<style>
@font-face { font-family: Gabarito; src: url("${raw(FONT)}") format("woff2"); font-weight: 100 900; font-display: swap; }
${css}
${pageCss}
</style>
</head>
<body>
<a class="skip" href="#${skip.id}">${skip.label}</a>
<header>
<div class="wrap">
<div class="bar">
<div class="lead">
<span class="brand"><img src="/favicon.svg" alt="" width="32" height="32"><span class="word">Flarebell</span></span>
<nav aria-label="Main">
<a class="ctl" href="/admin/alerts"${current(active, "alerts")}>Alerts</a>
<a class="ctl" href="/admin/apps"${current(active, "apps")}>Apps</a>
<a class="ctl" href="/admin/team"${current(active, "teams")}>Teams</a>
<a class="ctl" href="/admin/status"${current(active, "status")}>Status</a>
</nav>
</div>
${button ? html`<a class="btn" href="/admin/apps/new">Connect an app</a>` : ""}
</div>
${heading ? html`<h1>${title}</h1>` : ""}
${headerExtra}
</div>
</header>
<main class="wrap"${skip.inside ? "" : raw(` id="${skip.id}" tabindex="-1"`)}${view ? raw(` data-view="${view}"`) : ""}>
${content}
</main>
</body>
</html>`;
