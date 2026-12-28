// The switch for handing alerts to an agent, and what it is connected to.

import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import type { handoffStatus } from "../services/handoffs";
import type { AdminEnv } from "./access";
import { appHref, ctxOf } from "./forms";
import { type Content, formGuards, pageHeaders, shell } from "./layout";
import { handoffOperations, runOperation } from "./operations";

const DOCS_URL = "https://tajd.github.io/flarebell/deploy/#9-optional-send-alerts-to-projektor";

const css = raw(`
.switch { margin-bottom: 32px; }
.switch .ctl { border-color: var(--ink); color: var(--ink); }
.apps-sent li { padding: 8px 0; border-top: 1px solid currentColor; }
`);

export const connectHint = (): Content =>
	html`<p>To send alerts to an agent, set <code>PROJEKTOR_MCP_URL</code> and <code>PROJEKTOR_TOKEN</code> on Flarebell's Worker. <a href="${DOCS_URL}">How to set it up</a></p>`;

function render(
	{ host, stopped, apps }: Awaited<ReturnType<typeof handoffStatus>>,
	signin: boolean
): Content {
	const press = (action: "start" | "stop", label: string) =>
		html`<form class="switch" method="post" action="/admin/projektor/${action}">
<button class="ctl" type="submit">${label}</button>
</form>`;
	const state = stopped
		? html`<p><strong>Sending is stopped. No tickets are filed.</strong></p>
${press("start", "Start sending")}`
		: host
			? html`<p><strong>Sending is running.</strong></p>
${press("stop", "Stop sending")}`
			: "";
	return shell({
		title: "Send alerts to an agent",
		active: "apps",
		css,
		content: html`${signin ? html`<div class="notice" role="status"><p>Nothing was changed. If you pressed a button and then had to sign in again, press it again.</p></div>` : ""}
${host ? html`<p>An alert sent to an agent is filed as a ticket in the Projektor at <strong>${host}</strong>.</p>` : connectHint()}
${state}
${
	host
		? html`<h2>Apps with a project</h2>
${
	apps.length
		? html`<ul class="apps-sent">${apps.map(
				(app) => html`<li><a href="${appHref(app.id)}">${app.name}</a>: ${app.project}</li>`
			)}</ul>`
		: html`<p>No app has one. Set a project on an app's page.</p>`
}`
		: ""
}`,
	});
}

export const projektorPages = new Hono<AdminEnv>();

projektorPages.use(...pageHeaders);

for (const guard of formGuards) projektorPages.post("*", guard);

projektorPages.get("/", async (c) => {
	const status = await runOperation(handoffOperations.status, ctxOf(c), {});
	return c.html(render(status, c.req.query("notice") === "signin"));
});

const press = (operation: typeof handoffOperations.stop) => async (c: Context<AdminEnv>) => {
	await runOperation(operation, ctxOf(c), {});
	return c.redirect("/admin/projektor", 303);
};

projektorPages.post("/stop", press(handoffOperations.stop));
projektorPages.post("/start", press(handoffOperations.start));

// Access drops the POST when it sends someone to sign in, then brings them back here with GET.
for (const path of ["/stop", "/start"]) {
	projektorPages.get(path, (c) => c.redirect("/admin/projektor?notice=signin", 303));
}
