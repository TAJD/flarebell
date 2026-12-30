// A team's webhooks, managed from the page of one of its apps.

import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { type App, getApp } from "../services/apps";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import { MAX_WEBHOOKS, NAME_MAX, URL_MAX } from "../services/webhooks";
import type { AdminEnv } from "./access";
import {
	appHref,
	ctxOf,
	describedBy,
	errorSummary,
	fieldError,
	formText,
	type Problem,
	renderMissingApp,
} from "./forms";
import { type Content, shell, time } from "./layout";
import { runOperation, webhookOperations } from "./operations";

const DOCS_URL = "https://tajd.github.io/flarebell/webhooks/";

type Problems = Partial<Record<"name" | "url", Problem>>;
type Hook = App["webhooks"][number];

const hookHref = (app: App, { id }: Hook, action: "test" | "remove") =>
	`${appHref(app.id)}/webhooks/${encodeURIComponent(id)}/${action}`;

function latest({ lastError, lastErrorAt, lastOkAt }: Hook): Content | string {
	if (lastError) {
		return html`<strong class="problem">Failed</strong> ${time(lastErrorAt as number)}: ${lastError}`;
	}
	return lastOkAt ? html`Sent ${time(lastOkAt)}` : "Nothing sent yet";
}

export function webhookSection(app: App): Content {
	const form = (hook: Hook, action: "test" | "remove", label: string, to: string) =>
		html`<form method="post" action="${hookHref(app, hook, action)}">
<button class="ctl" type="submit">${label}<span class="sr"> ${to}${hook.name}</span></button>
</form>`;
	return html`<h3 id="webhooks">Webhooks</h3>
<p>They are for the whole team: every app ${app.team} owns sends its alerts to them.</p>
${
	app.webhooks.length
		? html`<ul class="hooks">${app.webhooks.map(
				(hook) => html`<li>
<span><strong>${hook.name}</strong>, ${hook.host}</span>
<span>${latest(hook)}</span>
<div class="hook-acts">
${form(hook, "test", "Send a test", "to ")}
${form(hook, "remove", "Remove", "")}
</div>
</li>`
			)}</ul>`
		: ""
}
${
	app.webhooks.length < MAX_WEBHOOKS
		? html`<a class="link" href="${appHref(app.id)}/webhooks/new">Add a webhook</a>`
		: html`<p>A team can have ${MAX_WEBHOOKS} webhooks. Remove one to add another.</p>`
}`;
}

/** What has just happened to a webhook, going by the address the app's page was reached with. */
export function webhookNotice(app: App, query: Record<string, string>): Content | "" {
	const tested = app.webhooks.find((hook) => hook.id === query.tested);
	if (tested?.lastError) {
		return html`<div class="notice" role="alert"><p>The test to ${tested.name} failed: it ${tested.lastError}.</p></div>`;
	}
	const said = tested
		? `The test to ${tested.name} was accepted.`
		: query.webhook === "removed"
			? "Webhook removed."
			: query.notice === "signin"
				? "Nothing was changed. If you filled in a form or pressed a button and then had to sign in again, do it again."
				: "";
	return said ? html`<div class="notice" role="status"><p>${said}</p></div>` : "";
}

const page = (title: string, content: Content) =>
	shell({ title, active: "apps", css: raw(""), content });

/** The address is never filled back in: nothing shows it once it has been entered. */
function renderForm(app: App, name = "", problems: Problems = {}, problem?: string): Content {
	const summary = (["name", "url"] as const).flatMap((field): [string, Problem][] => {
		const found = problems[field];
		return found ? [[field, found]] : [];
	});
	return page(
		"Add a webhook",
		html`${errorSummary(summary)}
${problem ? html`<div class="notice" role="alert"><p>${problem}</p></div>` : ""}
<p>Flarebell sends each change to an alert to this address, for every app ${app.team} owns. <a href="${DOCS_URL}">How to receive them</a></p>
<form class="stack" method="post" action="${appHref(app.id)}/webhooks/new" novalidate>
<div class="field">
<label for="name">Name</label>
<p class="hint" id="name-hint">To tell it apart, for example PagerDuty.</p>
${fieldError("name", problems.name)}
<input type="text" id="name" name="name" value="${name}" maxlength="${NAME_MAX}" autocomplete="off" ${describedBy("name", problems.name)}>
</div>
<div class="field">
<label for="url">Address</label>
<p class="hint" id="url-hint">Starts with https://. Flarebell only shows its host after this.</p>
${fieldError("url", problems.url)}
<input type="text" id="url" name="url" inputmode="url" maxlength="${URL_MAX}" autocomplete="off" spellcheck="false" ${describedBy("url", problems.url)}>
</div>
<div class="actions">
<button class="btn" type="submit">Add webhook</button>
<a href="${appHref(app.id)}">Cancel</a>
</div>
</form>`
	);
}

const renderSecret = (app: App, name: string, secret: string) =>
	page(
		"Webhook added",
		html`<div class="notice" role="status"><p>${name} was added.</p></div>
<p>This is its signing secret. Give it to the receiver now: it isn't shown again. If you lose it, remove the webhook and add it again.</p>
<pre>${secret}</pre>
<p><a class="link" href="${appHref(app.id)}">Back to ${app.name}</a></p>`
	);

export const webhookPages = new Hono<AdminEnv>();

const appOf = (c: Context<AdminEnv>) => getApp(ctxOf(c), c.req.param("serviceId") as string);

webhookPages.onError((err, c) => {
	if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
	throw err;
});

webhookPages.get("/", (c) => c.redirect(appHref(c.req.param("serviceId") as string), 303));

webhookPages.get("/new", async (c) => {
	const app = await appOf(c);
	return app ? c.html(renderForm(app)) : c.html(renderMissingApp(), 404);
});

webhookPages.post("/new", async (c) => {
	const app = await appOf(c);
	if (!app) return c.html(renderMissingApp(), 404);
	const body = await c.req.parseBody();
	const name = formText(body, "name");
	try {
		const added = await runOperation(webhookOperations.add, ctxOf(c), {
			teamId: app.teamId,
			name,
			url: formText(body, "url"),
		});
		return c.html(renderSecret(app, added.name, added.secret));
	} catch (err) {
		if (err instanceof ValidationError) {
			const problems: Problems = {};
			for (const { field, message } of err.issues) {
				problems[field as keyof Problems] ??= { message };
			}
			return c.html(renderForm(app, name, problems), 422);
		}
		if (err instanceof ConflictError) {
			return c.html(renderForm(app, name, {}, err.message), 409);
		}
		throw err;
	}
});

for (const action of ["test", "remove"] as const) {
	// Signing in again after a press comes back here without the form.
	webhookPages.get(`/:webhookId/${action}`, (c) =>
		c.redirect(`${appHref(c.req.param("serviceId") as string)}?notice=signin`, 303)
	);
	webhookPages.post(`/:webhookId/${action}`, async (c) => {
		const app = await appOf(c);
		if (!app) return c.html(renderMissingApp(), 404);
		const webhookId = c.req.param("webhookId");
		const ids = { teamId: app.teamId, webhookId };
		if (action === "test") await runOperation(webhookOperations.test, ctxOf(c), ids);
		else await runOperation(webhookOperations.remove, ctxOf(c), ids);
		const done = action === "test" ? `tested=${encodeURIComponent(webhookId)}` : "webhook=removed";
		return c.redirect(`${appHref(app.id)}?${done}`, 303);
	});
}
