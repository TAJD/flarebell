import { PRIVACY_LEVELS, type PrivacyLevel } from "@flarebell/shared";
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { NAMES_SHOWN, nameList } from "../name-list";
import { projektorConfig } from "../notifier/projektor";
import { listUnregistered, type UnregisteredRow } from "../services/activity";
import {
	type App,
	type AppRow,
	getApp,
	type LastError,
	lastError,
	listApps,
	listTeamOptions,
} from "../services/apps";
import { ConnectConflict, changeApp, connectApp, NEW_TEAM } from "../services/connect";
import { now } from "../services/context";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import { AddKey, addKey, MAX_KEYS } from "../services/integrations";
import { deleteService, UpdateService, updateService } from "../services/services";
import { NoConfirmedMembers, sendTestAlert, TestTooSoon } from "../services/test-alert";
import type { AdminEnv } from "./access";
import { alertSettingsPages } from "./app-alerts";
import {
	CHANGE_FIELDS,
	CONNECT_FIELDS,
	DEFAULTS,
	DOCS_URL,
	type Field,
	KINDS,
	type Problems,
	page,
	renderChange,
	renderForm,
	renderRemove,
	SIGNING_URL,
	type Values,
} from "./app-form";
import {
	appHref,
	ctxOf,
	describedBy,
	errorSummary,
	fieldError,
	formText,
	type Problem,
	renderMissingApp,
	teamHref,
} from "./forms";
import { ago, type Content, formGuards, pageHeaders, time } from "./layout";
import { handoffOperations, runOperation } from "./operations";
import {
	ALREADY_CONFIRMED,
	type EmailCode,
	NOT_SENT,
	personStatus,
	readEmailCode,
	sendNewLink,
} from "./people";
import { connectHint } from "./projektor";
import { ruleSentence } from "./rule-words";
import { webhookNotice, webhookPages, webhookSection } from "./webhooks";

const MIDDLEWARE_URL = "https://github.com/TAJD/flarebell/blob/main/middleware/hono.ts";
const CLIENT_URL = "https://github.com/TAJD/flarebell/blob/main/middleware/client.ts";
const CLIENT_DOCS_URL = `${DOCS_URL}/send-typescript/`;
const SEND_URL = `${DOCS_URL}/send-other/`;
const code = (text: string) => html`<pre>${text}</pre>`;

function appRow(app: AppRow): Content {
	return html`<li><a class="app" href="${appHref(app.id)}">
<span class="t">${app.name}</span>
<span class="meta">
${app.alertsSomeone ? "" : html`<span><strong>Nobody gets alerts</strong></span>`}
${app.switchedOff ? html`<span><strong>Alerts are switched off</strong></span>` : ""}
<span>Team: ${app.team}</span>
<span>Alerts from: ${app.environments.join(", ")}</span>
<span>${app.outside ? "Signs in with a key" : "Cloudflare Worker"}</span>
<span>${app.lastHeardAt ? html`Last heard from ${time(app.lastHeardAt)}` : "Waiting to hear from it"}</span>
</span>
</a></li>`;
}

const plural = (n: number, noun: string) =>
	`${n.toLocaleString("en-US")} ${noun}${n === 1 ? "" : "s"}`;

function unregisteredRow({ name, lastSeenAt, dropped }: UnregisteredRow): Content {
	return html`<li><span class="t">${name}</span>
<span class="meta"><span>Last seen ${time(lastSeenAt)}</span><span>${plural(dropped, "error")} dropped</span></span>
<a class="link" href="/admin/apps/new?name=${encodeURIComponent(name)}">Add this app<span class="sr"> ${name}</span></a></li>`;
}

function renderList(apps: AppRow[], unregistered: UnregisteredRow[], removed: boolean): Content {
	return page(
		"Apps",
		html`${removed ? html`<div class="notice" role="status"><p>App removed.</p></div>` : ""}
${apps.length || unregistered.length ? html`<p class="note">All times are in UTC.</p>` : ""}
${
	apps.length
		? html`<ul class="apps">${apps.map(appRow)}</ul>`
		: html`<p>No apps are connected yet. An app is anything that reports its errors to Flarebell, and Flarebell emails a team when it keeps failing.</p>
<p><a class="link" href="/admin/apps/new">Connect your first app</a></p>`
}
${
	unregistered.length
		? html`<section class="unregistered" aria-labelledby="unregistered">
<h2 id="unregistered">Not connected yet</h2>
<p>These names sent errors that Flarebell dropped, because no app has that name.</p>
<ul class="unreg">${unregistered.map(unregisteredRow)}</ul>
</section>`
		: ""
}
<p><a class="link" href="/admin/keys">Keys for tools and agents</a></p>
<p><a class="link" href="/admin/projektor">Send alerts to an agent</a></p>`,
		{ button: true }
	);
}

interface Notes {
	email?: EmailCode;
	keyProblem?: string;
	keyAdded?: boolean;
	kindChanged?: boolean;
	settingsSaved?: boolean;
	testProblem?: string;
	privacySaved?: boolean;
	projectSaved?: boolean;
	project?: { typed: string; problem: string };
	query?: Record<string, string>;
}

function emailNotice(code: EmailCode | undefined): Content | "" {
	if (!code) return "";
	const notice = (title: string, text: string) =>
		html`<div class="notice" id="emailed" tabindex="-1"><h3>${title}</h3><p>${text}</p></div>`;
	if (code === "already" || code === "untold") {
		return notice("Already confirmed", ALREADY_CONFIRMED[code]);
	}
	return code === "sent"
		? notice(
				"Confirmation email sent",
				"If it doesn't arrive, check Junk and, on Microsoft 365, quarantine."
			)
		: notice(
				"Confirmation email not sent",
				`${code === "soon" ? "" : "The confirmation email could not be sent. "}${NOT_SENT[code]}`
			);
}

function resendForm(app: App, { id, email }: App["members"][number]): Content {
	return html`<form class="act" method="post" action="${appHref(app.id)}/members/${encodeURIComponent(id)}/resend">
<button class="ctl" type="submit">Send a new link<span class="sr"> to ${email}</span></button>
</form>`;
}

function testAlert({ id, lastTest }: App, problem: string | undefined): Content {
	return html`<div id="test">
${problem ? html`<p class="err">${problem}</p>` : ""}
<form class="act" method="post" action="${appHref(id)}/test">
<button class="ctl" type="submit" aria-describedby="test-hint">Send a test email</button>
<p id="test-hint">Sends a test email to everyone confirmed on the team. It doesn't check that the app can report errors.</p>
</form>
${
	lastTest
		? html`<h3>Latest test</h3>
<p>Tested ${time(lastTest.sentAt)}.</p>
<ul class="members">${lastTest.results.map(
				(r) =>
					html`<li>${r.recipient}: ${r.status === "sent" ? "Sent" : html`Failed${r.error ? html`: ${r.error}` : ""}`}</li>`
			)}</ul>
<p>Sent means the mail server accepted the email. If it doesn't arrive, check Junk and, on Microsoft 365, quarantine.</p>`
		: ""
}
</div>`;
}

const confirmedOf = (app: App) => app.members.filter((m) => m.confirmed);

/** A team with a webhook has someone to tell, unless it is failing. */
const tellsSomeone = (app: App) =>
	confirmedOf(app).length > 0 ||
	(app.webhooks.length > 0 && !app.webhooks.some((hook) => hook.lastError));

function peopleStep(app: App, notes: Notes): Content {
	const confirmed = confirmedOf(app).map((m) => m.email);
	const waiting = app.members.filter((m) => !m.confirmed);
	const failing = app.webhooks.find((hook) => hook.lastError);
	const team = (text: string) => html`<a href="${teamHref(app.teamId)}">${text}</a>`;
	const who = confirmed.length
		? html`<p>${nameList(confirmed)} ${confirmed.length === 1 ? "gets" : "get"} the alerts.</p>`
		: failing
			? html`<p><strong>A webhook is failing</strong>, and no one on this app's team gets email. See Webhooks below.</p>`
			: app.webhooks.length
				? html`<p>Alerts go to ${nameList(app.webhooks.map((hook) => hook.name))}. No one on this app's team gets email.</p>`
				: html`<p><strong>Nobody gets alerts</strong> for this app yet. ${
						waiting.length
							? "Someone has to open the link in their confirmation email."
							: html`No one is on its team. ${team(`Add someone to ${app.team}`)}`
					}</p>`;
	return html`${emailNotice(notes.email)}
${who}
${
	waiting.length
		? html`<ul class="members">${waiting
				.slice(0, NAMES_SHOWN)
				.map((m) => html`<li>${m.email}: ${personStatus(m)}${resendForm(app, m)}</li>`)}</ul>
${waiting.length > NAMES_SHOWN ? html`<p>And ${waiting.length - NAMES_SHOWN} more who haven't confirmed.</p>` : ""}
<p>If a confirmation email hasn't arrived, check Junk and, on Microsoft 365, quarantine.</p>`
		: ""
}
${app.members.length ? html`<p>${team(`Change who is on ${app.team}`)}</p>` : ""}
${confirmed.length ? testAlert(app, notes.testProblem) : ""}`;
}

const HONO_TEST = `app.get("/flarebell-test", () => {
	throw new Error("Flarebell test");
});`;
const JS_TEST = `flarebell.report(new Error("Flarebell test"), { errorKind: "job", route: "test" });`;

function tryAnError(app: App): Content {
	const check = "then check here.";
	const how = !app.integration
		? html`<p>Deploy a route that fails, open it once, ${check}</p>${code(HONO_TEST)}`
		: app.integration.client === "js"
			? html`<p>Report one error on purpose, ${check}</p>${code(JS_TEST)}`
			: html`<p>Send one event, ${check} <a href="${SEND_URL}">From another language</a> has one to copy.</p>`;
	return html`${how}
${app.mainRule.enabled ? html`<p>A new app's first error always sends an alert.</p>` : ""}`;
}

function quietNews(
	app: App,
	{ at, environment }: Pick<LastError, "at" | "environment">,
	which: "An" | "Another"
): Content {
	const settings = html`<a href="${appHref(app.id)}/alerts">Change alert settings</a>`;
	const arrived = html`${which} error arrived ${ago(at, now())}`;
	if (!app.environments.includes(environment)) {
		return html`<p>${arrived} from ${environment}, which doesn't send alerts. ${nameList(app.environments)} ${app.environments.length === 1 ? "does" : "do"}.</p>`;
	}
	return which === "An" && app.firstAlert === null
		? html`<p>${arrived}, but its alert settings didn't send an alert. ${settings}</p>`
		: html`<p>${arrived}. It hasn't sent an alert. ${ruleSentence(app.mainRule)} ${settings}</p>`;
}

function errorNews(app: App, last: LastError | null): Content | "" {
	if (!last) {
		if (app.firstAlert === null) return "";
		return html`<p>${
			app.firstAlert === "before"
				? "This app was connected before Flarebell had this checklist."
				: "An error has already sent an alert, which has since been deleted."
		}</p>`;
	}
	if (!last.alerted) return quietNews(app, last, "An");
	const { emailed } = last;
	const outcome = emailed.length
		? `, and ${nameList(emailed)} ${emailed.length === 1 ? "was" : "were"} emailed.`
		: last.failed
			? ", but the email couldn't be sent. Check your email settings, then send a test email."
			: tellsSomeone(app)
				? "."
				: app.members.length
					? ". Nobody was emailed, because nobody has confirmed yet. They'll get it when they do, if the alert is still open."
					: ". Nobody was emailed, because no one is on the team.";
	return html`<p>An error arrived ${ago(last.at, now())}${outcome} <a href="/admin/alerts/${encodeURIComponent(last.id)}">See the alert</a></p>
${last.quiet ? quietNews(app, last.quiet, "Another") : ""}`;
}

function errorStep(app: App, last: LastError | null, done: boolean): Content {
	const arrived = app.firstAlert !== null || last?.alerted;
	// The time makes each address new, or the browser would only scroll.
	return html`${errorNews(app, last)}
${arrived ? "" : tryAnError(app)}
${done ? html`<a class="link" href="/admin/alerts?service=${encodeURIComponent(app.id)}">See this app's alerts</a>` : html`<div class="act"><a class="ctl" href="${appHref(app.id)}?at=${now()}#check">Check again</a></div>`}`;
}

function connectStep(app: App, env: AdminEnv["Bindings"], notes: Notes, done: boolean): Content {
	const steps = app.integration ? outsideSteps(app, env, notes) : workerSteps(app);
	const changed = notes.kindChanged
		? html`<div class="notice" id="kind-changed" tabindex="-1"><p><strong>Settings saved.</strong> The app now has different steps to follow.</p></div>`
		: "";
	if (!done) {
		return html`${changed}${steps}
<p>${app.integration ? "This step is done once the app asks Flarebell for a token." : "A Worker only shows up here once it reports an error, so this step and step 3 are done together."}</p>`;
	}
	return html`${changed}${app.lastHeardAt ? html`<p>Last heard from ${ago(app.lastHeardAt, now())}.</p>` : ""}
<details${notes.keyProblem || notes.keyAdded || notes.kindChanged ? raw(" open") : ""}><summary>See the steps again</summary>
${steps}
</details>`;
}

function checklist(
	app: App,
	env: AdminEnv["Bindings"],
	last: LastError | null,
	notes: Notes
): { left: number; content: Content } {
	// Without a key it can't report, whatever it did before.
	const heard =
		app.integration?.keys.length !== 0 &&
		(app.lastHeardAt !== null || app.firstAlert !== null || last !== null);
	const told = tellsSomeone(app);
	const alerted = app.firstAlert !== null || !!last?.alerted;
	const unsent = !!last?.alerted && last.failed && last.emailed.length === 0;
	const checked = alerted && told && !unsent;
	const steps: [title: string, done: boolean, body: Content][] = [
		["Add Flarebell to your app", heard, connectStep(app, env, notes, heard)],
		["Get someone to confirm their address", told, peopleStep(app, notes)],
		["Check that an error gets through", checked, errorStep(app, last, checked)],
	];
	const next = steps.findIndex(([, done]) => !done);
	return {
		left: steps.filter(([, done]) => !done).length,
		content: html`<ol class="check">${steps.map(
			([title, done, body], i) => html`<li id="${["connect", "people", "check"][i]}">
<h2>${i + 1}. ${title}</h2>
<p class="mark">${done ? html`<strong>Done</strong>` : i === next ? html`<strong class="now">Do this now</strong>` : "Not done yet"}</p>
${body}
</li>`
		)}</ol>`,
	};
}

function kindOf({ integration }: App): string {
	const kind = integration ? integration.client : "hono";
	return KINDS.find(([value]) => value === kind)?.[1] ?? "An app that signs in with a key";
}

function settings(app: App, open: boolean): Content {
	return html`<details class="settings"${open ? raw(" open") : ""}><summary><h2>Settings for this app</h2></summary>
<dl>
<dt>Team</dt><dd><a href="${teamHref(app.teamId)}">${app.team}</a></dd>
<dt>Kind</dt><dd>${kindOf(app)}</dd>
<dt>Environments</dt><dd>${app.environments.join(", ")}</dd>
<dt>Alerts</dt><dd>${ruleSentence(app.mainRule)}${app.groups ? html`<br>And ${plural(app.groups, "group")} for some errors.` : ""}</dd>
</dl>
<ul>
<li><a class="link" href="${appHref(app.id)}/settings">Change settings</a></li>
<li><a class="link" href="${appHref(app.id)}/alerts">Change alert settings</a></li>
<li><a class="link" href="${appHref(app.id)}/remove">Remove this app</a></li>
</ul>
</details>
${webhookSection(app)}`;
}

const PRIVACY: Record<PrivacyLevel, [name: string, keeps: string]> = {
	standard: [
		"Standard",
		"Keeps the message. Card numbers, IP addresses and tokens are still removed.",
	],
	masked: [
		"Masked",
		"Replaces ids, numbers and quoted text in the message. Leaves out request headers.",
	],
	location: [
		"Type and location only",
		"Leaves out the message and request headers. Keeps the error's name and where it happened.",
	],
};

function privacyForm(app: App): Content {
	return html`<h2>Privacy</h2>
<form class="stack privacy" method="post" action="${appHref(app.id)}/privacy">
<fieldset aria-describedby="privacy-hint">
<legend>What Flarebell keeps from each error</legend>
<p class="hint" id="privacy-hint">A change applies to new errors within about a minute. Details already stored or emailed stay until they expire. <a href="${DOCS_URL}/personal-data/">Keep personal data out</a></p>
${PRIVACY_LEVELS.map(
	(level) =>
		html`<label class="choice"><input type="radio" name="privacy" value="${level}"${
			app.privacy === level ? raw(" checked") : ""
		}><span><strong>${PRIVACY[level][0]}.</strong> ${PRIVACY[level][1]}</span></label>`
)}
</fieldset>
<label class="choice"><input type="checkbox" name="shareMessages" value="on" aria-describedby="messages-hint"${
		app.shareMessages ? raw(" checked") : ""
	}><span><strong>Include error messages in webhooks, tickets and the API.</strong> <span id="messages-hint">Sent after the privacy level above is applied.</span></span></label>
<button class="btn" type="submit">Save privacy level</button>
</form>`;
}

function agentForm(app: App, env: AdminEnv["Bindings"], refused: Notes["project"]): Content {
	const id = "project";
	const problem = refused && { message: refused.problem };
	return html`<h2>Send to agent</h2>
${
	projektorConfig(env)
		? html`<form class="stack" method="post" action="${appHref(app.id)}/projektor" novalidate>
<div class="field">
<label for="${id}">Projektor project key</label>
<p class="hint" id="${id}-hint">Each alert of this app then has a button that files it there as a ticket. Leave it empty to turn that off.</p>
${fieldError(id, problem)}
<input type="text" id="${id}" name="${id}" value="${refused?.typed ?? app.projektorProject ?? ""}" spellcheck="false" autocomplete="off" ${describedBy(id, problem)}>
</div>
<button class="btn" type="submit">Save project</button>
</form>`
		: connectHint()
}`;
}

function workerSteps(app: App): Content {
	const [environment = "production"] = app.environments;
	const options =
		environment === "production"
			? `{ service: ${JSON.stringify(app.name)} }`
			: `{ service: ${JSON.stringify(app.name)}, environment: () => ${JSON.stringify(environment)} }`;
	return html`<p>This is for Hono apps running in the same Cloudflare account as Flarebell. For any other app, <a href="${appHref(app.id)}/settings#kind-js">change what kind of app it is</a>.</p>
<ol class="steps">
<li><p>Copy <a href="${MIDDLEWARE_URL}">${MIDDLEWARE_URL}</a> into your app, for example to <code>src/middleware/flarebell.ts</code>.</p></li>
<li><p>Add this to your app's <code>wrangler.toml</code>. Your app needs a compatibility date of 2024-04-03 or later.</p>
${code(`[[services]]
binding = "FLAREBELL"
service = "flarebell"
entrypoint = "ReportEntrypoint"

[version_metadata]
binding = "CF_VERSION_METADATA"`)}</li>
<li><p>Register it before your other middleware and routes.</p>
${code(`import { flarebell } from "./middleware/flarebell";

app.use(flarebell(${options}));`)}</li>
<li><p>Deploy your app. A tag makes versions readable in alerts.</p>
${code("wrangler deploy --tag v1.0.0")}</li>
</ol>`;
}

function keyBox(app: App, integrationId: string, problem: string | undefined): Content {
	const id = "publicKey";
	return html`<form class="stack" method="post" action="${appHref(app.id)}/integrations/${encodeURIComponent(integrationId)}/keys" novalidate>
<div class="field">
<label for="${id}">Public key</label>
<p class="hint" id="${id}-hint">The contents of client-public.pem, starting with BEGIN PUBLIC KEY.</p>
${fieldError(id, problem ? { message: problem } : undefined)}
<textarea id="${id}" name="publicKey" rows="6" spellcheck="false" autocomplete="off" ${describedBy(id, problem)}></textarea>
</div>
<button class="btn" type="submit">Add public key</button>
</form>`;
}

function outsideSteps(
	app: App,
	env: AdminEnv["Bindings"],
	{ keyProblem, keyAdded }: Notes
): Content {
	const integration = app.integration;
	if (!integration) return html``;
	const newest = integration.keys.at(-1);
	const base = env.PUBLIC_URL.replace(/\/+$/, "");
	const keys = integration.keys.length
		? html`<ul class="members">${integration.keys.map(
				(key) => html`<li>Key ID ${key.id}, added ${time(key.created_at)}</li>`
			)}</ul>`
		: "";
	return html`${
		env.TOKEN_SIGNING_KEY
			? ""
			: html`<div class="notice"><p>This app can't report yet, because Flarebell has no signing key. Do step 8 of the Deploy guide, <a href="${SIGNING_URL}">Optional: let apps outside Cloudflare send errors</a>.</p></div>`
	}
<ol class="steps">
<li><p>Make a key pair. Run these outside any repository. Git for Windows includes openssl.</p>
${code(`openssl genpkey -algorithm ed25519 -out client-private.pem
openssl pkey -in client-private.pem -pubout -out client-public.pem`)}</li>
<li><p>Add the public key to Flarebell. Paste the public key only, never the private one.</p>
${keys}
${
	integration.keys.length >= MAX_KEYS
		? html`${fieldError("publicKey", keyProblem ? { message: keyProblem } : undefined)}<p>This app has two keys, which is the limit. Remove one with the admin API before adding another.</p>`
		: keyBox(app, integration.id, keyProblem)
}</li>
<li>${keyAdded ? html`<div class="notice" id="key-added" tabindex="-1"><p><strong>Public key added.</strong> The settings below now have its key ID.</p></div>` : ""}
<p>Give the app these settings. Keep the private key in the app's secret store. It never goes to Flarebell.</p>
${code(`FLAREBELL_URL=${base}
FLAREBELL_INTEGRATION_ID=${integration.id}
FLAREBELL_KEY_ID=${newest ? newest.id : "(appears once you add the public key)"}
FLAREBELL_PRIVATE_KEY=(the contents of client-private.pem)`)}</li>
${integration.client === "other" ? "" : html`<li><p>${integration.client ? "Copy" : "For a JavaScript or TypeScript server, copy"} <a href="${CLIENT_URL}">${CLIENT_URL}</a> into your app, then follow <a href="${CLIENT_DOCS_URL}">From a TypeScript or JavaScript server</a>.</p></li>`}
${integration.client === "js" ? "" : html`<li><p>${integration.client ? "Sign in and send errors from your app's own code." : "For any other language, sign in and send errors from your own code."} Follow <a href="${SEND_URL}">From another language</a>.</p></li>`}
</ol>`;
}

function renderSetup(
	app: App,
	env: AdminEnv["Bindings"],
	last: LastError | null,
	notes: Notes
): Content {
	const { left, content } = checklist(app, env, last, notes);
	const problems: [string, Problem][] = [];
	if (notes.keyProblem) {
		const boxed = (app.integration?.keys.length ?? 0) < MAX_KEYS;
		problems.push([boxed ? "publicKey" : "publicKey-error", { message: notes.keyProblem }]);
	}
	if (notes.testProblem) {
		problems.push([confirmedOf(app).length ? "test" : "people", { message: notes.testProblem }]);
	}
	if (notes.project) problems.push(["project", { message: notes.project.problem }]);
	return page(
		app.name,
		html`${errorSummary(problems)}
${notes.settingsSaved ? html`<div class="notice" role="status"><p>Settings saved.</p></div>` : ""}
${notes.privacySaved ? html`<div class="notice" role="status"><p>Privacy level saved.</p></div>` : ""}
${notes.projectSaved ? html`<div class="notice" role="status"><p>Project saved.</p></div>` : ""}
${webhookNotice(app, notes.query ?? {})}
<p class="note">${
			left
				? `${app.name} is added. ${plural(left, "step")} left before it can alert anyone.`
				: html`${app.name} is connected.${app.lastHeardAt ? html` Last heard from ${ago(app.lastHeardAt, now())}.` : ""}`
		} All times are in UTC.</p>
${content}
${settings(app, left === 0)}
${privacyForm(app)}
${agentForm(app, env, notes.project)}`
	);
}

export const appPages = new Hono<AdminEnv>();

appPages.use(...pageHeaders);

for (const guard of formGuards) appPages.post("*", guard);

appPages.get("/", async (c) => {
	const ctx = ctxOf(c);
	return c.html(
		renderList(
			await listApps(ctx),
			await listUnregistered(ctx),
			c.req.query("notice") === "removed"
		)
	);
});

appPages.get("/new", async (c) => {
	const name = (c.req.query("name") ?? "").trim().slice(0, 100);
	return c.html(
		renderForm(await listTeamOptions(ctxOf(c)), !!c.env.TOKEN_SIGNING_KEY, { ...DEFAULTS, name })
	);
});

const readValues = (body: Record<string, unknown>, fields: readonly Field[]): Values => ({
	...DEFAULTS,
	...Object.fromEntries(
		fields.map((field) => [field, formText(body, field, field === "team" ? NEW_TEAM : "")])
	),
});

function problemsOf(err: unknown): { problems: Problems; status: 409 | 422 } {
	if (err instanceof ValidationError) {
		const problems: Problems = {};
		for (const { field, message } of err.issues) problems[field as Field] = { message };
		return { problems, status: 422 };
	}
	if (!(err instanceof ConnectConflict)) throw err;
	const problem = err.serviceId
		? {
				message: "An app with this name is already connected.",
				link: { href: appHref(err.serviceId), text: "Open its setup page" },
			}
		: { message: err.message };
	return { problems: { [err.field]: problem }, status: 409 };
}

appPages.post("/", async (c) => {
	const ctx = ctxOf(c);
	const body = await c.req.parseBody();
	const values = readValues(body, CONNECT_FIELDS);
	try {
		const { serviceId, email } = await connectApp(ctx, values);
		return c.redirect(
			`${appHref(serviceId)}${email && email !== "sent" ? `?email=${email}` : ""}`,
			303
		);
	} catch (err) {
		const { problems, status } = problemsOf(err);
		return c.html(
			renderForm(await listTeamOptions(ctx), !!c.env.TOKEN_SIGNING_KEY, values, problems),
			status
		);
	}
});

async function showSetup(
	c: Context<AdminEnv>,
	serviceId: string,
	notes: Pick<Notes, "keyProblem" | "testProblem" | "project"> = {},
	status: 200 | 409 | 422 | 429 = 200
) {
	const ctx = ctxOf(c);
	const app = await getApp(ctx, serviceId);
	if (!app) return c.html(renderMissingApp(), 404);
	const email = readEmailCode(c.req.query("email"));
	const privacySaved = c.req.query("saved") === "privacy";
	const projectSaved = c.req.query("saved") === "project";
	const keyAdded = c.req.query("saved") === "key";
	const kindChanged = c.req.query("saved") === "kind";
	const settingsSaved = c.req.query("saved") === "settings";
	const query = c.req.query();
	return c.html(
		renderSetup(app, c.env, await lastError(ctx, serviceId), {
			...notes,
			email,
			privacySaved,
			projectSaved,
			keyAdded,
			kindChanged,
			settingsSaved,
			query,
		}),
		status
	);
}

appPages.route("/:serviceId/alerts", alertSettingsPages);
appPages.route("/:serviceId/webhooks", webhookPages);

appPages.get("/:serviceId", (c) => showSetup(c, c.req.param("serviceId")));

for (const form of [
	"privacy",
	"projektor",
	"test",
	"members/:memberId/resend",
	"integrations/:integrationId/keys",
]) {
	// Signing in again after a press comes back here without the form.
	appPages.get(`/:serviceId/${form}`, (c) =>
		c.redirect(`${appHref(c.req.param("serviceId") as string)}?notice=signin`, 303)
	);
}

appPages.on(["GET", "POST"], "/:serviceId/settings", async (c) => {
	const ctx = ctxOf(c);
	const app = await getApp(ctx, c.req.param("serviceId"));
	if (!app) return c.html(renderMissingApp(), 404);
	const show = async (values: Values, problems?: Problems) =>
		renderChange(app, await listTeamOptions(ctx), !!c.env.TOKEN_SIGNING_KEY, values, problems);
	if (c.req.method !== "POST") {
		return c.html(
			await show({
				...DEFAULTS,
				name: app.name,
				kind: app.integration ? (app.integration.client ?? "") : "hono",
				team: app.teamId,
				environments: app.environments.join(", "),
			})
		);
	}
	const values = readValues(await c.req.parseBody(), CHANGE_FIELDS);
	try {
		const { email, kindChanged } = await changeApp(ctx, app.id, values);
		const query = new URLSearchParams({ saved: kindChanged ? "kind" : "settings" });
		if (email) query.set("email", email);
		const at = email ? "#emailed" : kindChanged ? "#kind-changed" : "";
		return c.redirect(`${appHref(app.id)}?${query}${at}`, 303);
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
		const { problems, status } = problemsOf(err);
		return c.html(await show(values, problems), status);
	}
});

appPages.on(["GET", "POST"], "/:serviceId/remove", async (c) => {
	const ctx = ctxOf(c);
	const app = await getApp(ctx, c.req.param("serviceId"));
	if (!app) return c.html(renderMissingApp(), 404);
	if (c.req.method !== "POST") return c.html(renderRemove(app));
	try {
		await deleteService(ctx, { serviceId: app.id });
	} catch (err) {
		// Someone else removed it after the check above.
		if (!(err instanceof NotFoundError)) throw err;
	}
	return c.redirect("/admin/apps?notice=removed", 303);
});

appPages.post("/:serviceId/privacy", async (c) => {
	const serviceId = c.req.param("serviceId");
	const body = await c.req.parseBody();
	const parsed = UpdateService.safeParse({
		serviceId,
		privacy: formText(body, "privacy"),
		shareMessages: formText(body, "shareMessages") === "on",
	});
	if (!parsed.success) return showSetup(c, serviceId, {}, 422);
	try {
		await updateService(ctxOf(c), parsed.data);
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
		throw err;
	}
	return c.redirect(`${appHref(serviceId)}?saved=privacy`, 303);
});

appPages.post("/:serviceId/projektor", async (c) => {
	const serviceId = c.req.param("serviceId");
	const typed = formText(await c.req.parseBody(), "project");
	try {
		await runOperation(handoffOperations.setProject, ctxOf(c), { serviceId, project: typed });
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
		if (!(err instanceof ValidationError)) throw err;
		return showSetup(c, serviceId, { project: { typed, problem: err.issues[0].message } }, 422);
	}
	return c.redirect(`${appHref(serviceId)}?saved=project`, 303);
});

appPages.post("/:serviceId/test", async (c) => {
	const serviceId = c.req.param("serviceId");
	try {
		await sendTestAlert(ctxOf(c), serviceId);
		return c.redirect(`${appHref(serviceId)}#test`, 303);
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
		if (err instanceof TestTooSoon) {
			const testProblem =
				"A test was sent less than a minute ago. Wait a moment, then send another.";
			return showSetup(c, serviceId, { testProblem }, 429);
		}
		if (err instanceof NoConfirmedMembers) {
			const testProblem =
				"No one on the team has confirmed yet, so there is no one to send a test to.";
			return showSetup(c, serviceId, { testProblem }, 409);
		}
		throw err;
	}
});

appPages.post("/:serviceId/members/:memberId/resend", async (c) => {
	const { serviceId, memberId } = c.req.param();
	const ctx = ctxOf(c);
	const app = await getApp(ctx, serviceId);
	if (!app?.members.some((m) => m.id === memberId)) return c.html(renderMissingApp(), 404);
	const code = await sendNewLink(ctx, { teamId: app.teamId, memberId });
	return c.redirect(`${appHref(serviceId)}${code ? `?email=${code}#emailed` : ""}`, 303);
});

appPages.post("/:serviceId/integrations/:integrationId/keys", async (c) => {
	const { serviceId, integrationId } = c.req.param();
	const body = await c.req.parseBody();
	const parsed = AddKey.safeParse({
		serviceId,
		integrationId,
		publicKey: formText(body, "publicKey"),
	});
	try {
		if (!parsed.success) throw ValidationError.fromZod(parsed.error);
		await addKey(ctxOf(c), parsed.data);
		return c.redirect(`${appHref(serviceId)}?saved=key#key-added`, 303);
	} catch (err) {
		if (err instanceof ValidationError) {
			return showSetup(c, serviceId, { keyProblem: err.issues[0].message }, 422);
		}
		if (err instanceof ConflictError)
			return showSetup(c, serviceId, { keyProblem: err.message }, 409);
		if (err instanceof NotFoundError) return c.html(renderMissingApp(), 404);
		throw err;
	}
});
