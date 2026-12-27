// The keys that tools and agents use the API with.

import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { type ApiKey, CreateKey, KEY_ACTIONS, KEY_NAME_MAX } from "../services/api-keys";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import { listServiceOptions } from "../services/incidents";
import type { AdminEnv } from "./access";
import { ctxOf, describedBy, errorSummary, fieldError, formText, type Problem } from "./forms";
import { type Content, formGuards, pageHeaders, shell, time } from "./layout";
import { apiKeyOperations, runOperation } from "./operations";

const DOCS_URL = "https://tajd.github.io/flarebell/agents/";

const css = raw(`
.keys li { padding: 12px 0; border-top: 1px solid currentColor; }
.keys h2, .keys h3 { margin: 0; font-size: 20px; }
.keys .ctl { margin-top: 8px; border-color: var(--ink); color: var(--ink); }
`);

interface App {
	id: string;
	name: string;
}

interface Values {
	name: string;
	apps: string[];
	actions: string[];
}

type Problems = Partial<Record<"name" | "apps", Problem>>;

const DEFAULTS: Values = {
	name: "",
	apps: [],
	actions: KEY_ACTIONS.filter((action) => action.ticked).map((action) => action.id),
};

const page = (title: string, content: Content) => shell({ title, active: "apps", css, content });

const can = (key: ApiKey) =>
	[
		"See alerts",
		...KEY_ACTIONS.filter((action) => key.actions.includes(action.id)).map((a) => a.label),
	].join(", ");

function keyItem(key: ApiKey, names: Map<string, string>): Content {
	const apps = key.apps.map((id) => names.get(id) ?? "a deleted app").join(", ");
	return html`<li><h3>${key.name}</h3>
<dl>
<dt>Apps</dt><dd>${apps}</dd>
<dt>Can</dt><dd>${can(key)}</dd>
<dt>Made</dt><dd>${time(key.createdAt)}</dd>
<dt>Last used</dt><dd>${key.lastUsedAt ? time(key.lastUsedAt) : "Never"}</dd>
${key.revokedAt ? html`<dt>Revoked</dt><dd>${time(key.revokedAt)}</dd>` : ""}
</dl>
${
	key.revokedAt
		? ""
		: html`<form method="post" action="/admin/keys/${encodeURIComponent(key.id)}/revoke">
<button class="ctl" type="submit">Revoke<span class="sr"> ${key.name}</span></button>
</form>`
}</li>`;
}

function renderList(
	{ keys, revoked }: { keys: ApiKey[]; revoked: ApiKey[] },
	apps: App[],
	notice: string | undefined
): Content {
	const names = new Map(apps.map((app) => [app.id, app.name]));
	const said =
		notice === "revoked"
			? "Key revoked."
			: notice === "signin"
				? "Nothing was changed. If you pressed a button and then had to sign in again, press it again."
				: "";
	return page(
		"Keys for tools and agents",
		html`${said ? html`<div class="notice" role="status"><p>${said}</p></div>` : ""}
<p>A tool or a coding agent uses a key to read alerts and take them, for the apps you choose. <a href="${DOCS_URL}">Use alerts from a tool or agent</a></p>
<p class="note">All times are in UTC.</p>
<p><a class="link" href="/admin/keys/new">Make a key</a></p>
${keys.length ? html`<ul class="keys">${keys.map((key) => keyItem(key, names))}</ul>` : html`<p>There are no keys.</p>`}
${revoked.length ? html`<h2>Revoked</h2><ul class="keys">${revoked.map((key) => keyItem(key, names))}</ul>` : ""}`
	);
}

function renderForm(
	apps: App[],
	values: Values = DEFAULTS,
	problems: Problems = {},
	problem?: string
): Content {
	const targets = { name: "name", apps: apps[0] ? `app-${apps[0].id}` : "name" };
	const summary = (["name", "apps"] as const).flatMap((field): [string, Problem][] => {
		const found = problems[field];
		return found ? [[targets[field], found]] : [];
	});
	const box = (name: string, value: string, label: string, ticked: boolean, id?: string) =>
		html`<label class="choice"><input type="checkbox" name="${name}" value="${value}"${
			id ? raw(` id="${id}"`) : ""
		}${ticked ? raw(" checked") : ""}>${label}</label>`;
	if (apps.length === 0) {
		return page(
			"Make a key",
			html`<p>A key is for chosen apps, and none is connected yet. <a href="/admin/apps/new">Connect an app</a></p>`
		);
	}
	return page(
		"Make a key",
		html`${errorSummary(summary)}
${problem ? html`<div class="notice" role="alert"><p>${problem}</p></div>` : ""}
<form class="stack" method="post" action="/admin/keys/new" novalidate>
<div class="field">
<label for="name">Name</label>
<p class="hint" id="name-hint">Shown beside what the key does, for example Claude Code.</p>
${fieldError("name", problems.name)}
<input type="text" id="name" name="name" value="${values.name}" maxlength="${KEY_NAME_MAX}" autocomplete="off" ${describedBy("name", problems.name)}>
</div>
<fieldset ${describedBy("apps", problems.apps)}>
<legend>Apps</legend>
<p class="hint" id="apps-hint">Apps you connect later aren't added. To change a key, make another.</p>
${fieldError("apps", problems.apps)}
${apps.map((app) => box("apps", app.id, app.name, values.apps.includes(app.id), `app-${app.id}`))}
</fieldset>
<fieldset aria-describedby="actions-hint">
<legend>What it can do</legend>
<p>It can always see alerts.</p>
<p class="hint" id="actions-hint">Leave Resolve and Mute off for a coding agent. Error text can hold instructions written by a stranger.</p>
${KEY_ACTIONS.map((action) => box("actions", action.id, action.label, values.actions.includes(action.id)))}
</fieldset>
<div class="actions">
<button class="btn" type="submit">Make key</button>
<a href="/admin/keys">Cancel</a>
</div>
</form>`
	);
}

const renderKey = (name: string, key: string) =>
	page(
		"Key made",
		html`<div class="notice" role="status"><p>${name} was made.</p></div>
<p>This is the key. Copy it now: it isn't shown again. If you lose it, revoke it and make another.</p>
<pre>${key}</pre>
<p><a class="link" href="/admin/keys">Back to the keys</a></p>`
	);

export const keyPages = new Hono<AdminEnv>();

keyPages.use(...pageHeaders);

for (const guard of formGuards) keyPages.post("*", guard);

const appsFor = (c: Context<AdminEnv>) => listServiceOptions(ctxOf(c));

keyPages.get("/", async (c) => {
	const keys = await runOperation(apiKeyOperations.list, ctxOf(c), {});
	return c.html(renderList(keys, await appsFor(c), c.req.query("notice")));
});

keyPages.get("/new", async (c) => c.html(renderForm(await appsFor(c))));

keyPages.post("/new", async (c) => {
	const body = await c.req.parseBody({ all: true });
	const chosen = (field: string) =>
		[body[field] ?? []].flat().filter((value): value is string => typeof value === "string");
	const values: Values = {
		name: formText(body, "name"),
		apps: chosen("apps"),
		actions: chosen("actions"),
	};
	try {
		const parsed = CreateKey.safeParse(values);
		if (!parsed.success) throw ValidationError.fromZod(parsed.error);
		const made = await runOperation(apiKeyOperations.create, ctxOf(c), parsed.data);
		return c.html(renderKey(made.name, made.key));
	} catch (err) {
		if (err instanceof ValidationError) {
			const problems: Problems = {};
			for (const { field, message } of err.issues) {
				problems[field as keyof Problems] ??= { message };
			}
			return c.html(renderForm(await appsFor(c), values, problems), 422);
		}
		if (err instanceof ConflictError) {
			return c.html(renderForm(await appsFor(c), values, {}, err.message), 409);
		}
		throw err;
	}
});

// Signing in again after a press comes back here without the form.
keyPages.get("/:keyId/revoke", (c) => c.redirect("/admin/keys?notice=signin", 303));

keyPages.post("/:keyId/revoke", async (c) => {
	try {
		await runOperation(apiKeyOperations.revoke, ctxOf(c), { keyId: c.req.param("keyId") });
	} catch (err) {
		// Revoked already, for example from another window.
		if (!(err instanceof NotFoundError)) throw err;
	}
	return c.redirect("/admin/keys?notice=revoked", 303);
});
