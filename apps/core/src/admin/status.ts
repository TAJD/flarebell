// The banner on every page while Flarebell itself has a problem, and the Status page.

import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import type { Status } from "../services/status";
import type { AdminEnv } from "./access";
import { isDemo } from "./demo";
import { ctxOf } from "./forms";
import { type Content, pageHeaders, shell, time } from "./layout";
import { runOperation, statusOperations } from "./operations";

const DOCS_URL = "https://tajd.github.io/flarebell/alerts/#when-email-or-the-database-fails";

interface Fault {
	what: string;
	since?: number;
	means: string;
}

const emailFault = ({ email }: Status): Fault | undefined =>
	email?.failingSince
		? {
				what: "Flarebell can't send email.",
				since: email.failingSince,
				means: "Alerts still open and show here, but nobody is emailed about them.",
			}
		: undefined;

const databaseFault = ({ email }: Status): Fault | undefined =>
	email
		? undefined
		: {
				what: "Flarebell's database isn't answering.",
				means: "New errors are kept for up to a day, and open no alerts until it answers.",
			};

const savingFault = ({ saving }: Status): Fault | undefined =>
	saving?.behindSince
		? {
				what: "Flarebell is behind with saving errors.",
				since: saving.behindSince,
				means:
					"The errors that are waiting aren't counted, and open no alerts until they are saved.",
			}
		: undefined;

const said = ({ what, since, means }: Fault): Content =>
	html`<p><strong>${what}</strong>${since ? html` Since ${time(since)} UTC.` : ""} ${means}</p>`;

const banner = (faults: Fault[]) =>
	html`<section class="fault" aria-label="Problem with Flarebell"><div class="wrap">
${faults.map(said)}
<a class="link" href="/admin/status">See the status</a>
</div></section>`;

const readFor = (c: Parameters<MiddlewareHandler<AdminEnv>>[0]) =>
	runOperation(statusOperations.read, ctxOf(c), {});

const renderNoDatabase = () =>
	shell({
		title: "Page not available",
		css: raw(""),
		content: html`<p>This page needs the database. Try again in a few minutes.</p>`,
	});

export const statusBanner: MiddlewareHandler<AdminEnv> = async (c, next) => {
	await next();
	if (isDemo(c.env)) return;
	const failed = c.res.status === 500 && c.req.header("Accept")?.includes("text/html");
	if (!failed && !c.res.headers.get("Content-Type")?.startsWith("text/html")) return;
	const status = c.get("status") ?? (await readFor(c));
	if (failed) {
		if (!databaseFault(status)) return;
		c.res = await c.html(renderNoDatabase(), 503);
	}
	const faults = [emailFault, databaseFault, savingFault].flatMap((find) => find(status) ?? []);
	if (faults.length === 0) return;
	const shown = String(await banner(faults));
	c.res = new HTMLRewriter()
		.on("main", { element: (main) => void main.before(shown, { html: true }) })
		.transform(c.res);
};

const counted = (n: number, one: string, many: string) =>
	`${n.toLocaleString("en-US")} ${n === 1 ? one : many}`;

function emailItem(status: Status): Content {
	const { email } = status;
	if (!email) return html`<p>Unknown, because the database isn't answering.</p>`;
	const fault = emailFault(status);
	const waiting = email.waiting
		? `${counted(email.waiting, "alert is", "alerts are")} waiting to be sent.`
		: "No alerts are waiting to be sent.";
	return html`${
		fault
			? said(fault)
			: html`<p><strong>${email.lastSentAt ? "Working." : "No email has been sent yet."}</strong></p>`
	}
${email.lastSentAt ? html`<p>The last email went out ${time(email.lastSentAt)}.</p>` : ""}
<p>${waiting}${
		email.waiting && !fault
			? " Flarebell keeps trying. An address that can't receive email can hold one up."
			: ""
	}</p>`;
}

function savingItem(status: Status): Content {
	const { saving } = status;
	if (!saving) return html`<p>Unknown, because Cloudflare didn't say how many there are.</p>`;
	const fault = savingFault(status);
	return html`${fault ? said(fault) : ""}
<p>${
		saving.waiting
			? `${counted(saving.waiting, "error report is", "error reports are")} waiting.`
			: "None."
	}</p>`;
}

const renderStatus = (status: Status) => {
	const database = databaseFault(status);
	return shell({
		title: "Status",
		active: "status",
		css: raw("main h2 { margin-top: 24px; }"),
		content: html`<p>Whether Flarebell itself is working. All times are in UTC. <a href="${DOCS_URL}">What happens when something fails</a></p>
<h2>Email</h2>
${emailItem(status)}
<h2>Database</h2>
${database ? said(database) : html`<p><strong>Working.</strong></p>`}
<h2>Errors waiting to be saved</h2>
${savingItem(status)}`,
	});
};

export const statusPages = new Hono<AdminEnv>();

statusPages.use(...pageHeaders);

statusPages.get("/", async (c) => {
	const status = await readFor(c);
	c.set("status", status);
	return c.html(renderStatus(status));
});
