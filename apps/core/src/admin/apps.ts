import { PRIVACY_LEVELS, type PrivacyLevel } from "@flarebell/shared";
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { projektorConfig } from "../notifier/projektor";
import { listUnregistered, type UnregisteredRow } from "../services/activity";
import { type App, type AppRow, getApp, listApps, listTeamOptions } from "../services/apps";
import { ConnectConflict, connectApp, NEW_TEAM } from "../services/connect";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import { AddKey, addKey, MAX_KEYS } from "../services/integrations";
import { UpdateService, updateService } from "../services/services";
import { NoConfirmedMembers, sendTestAlert, TestTooSoon } from "../services/test-alert";
import type { AdminEnv } from "./access";
import { alertSettingsPages } from "./app-alerts";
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
import { type Content, formGuards, pageHeaders, shell, time } from "./layout";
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
const DOCS_URL = "https://tajd.github.io/flarebell";
const CLIENT_DOCS_URL = `${DOCS_URL}/send-typescript/`;
const SEND_URL = `${DOCS_URL}/send-other/`;
const SIGNING_URL = `${DOCS_URL}/deploy/#8-optional-let-apps-outside-cloudflare-send-errors`;
const FIELDS = ["name", "kind", "team", "teamName", "email", "environment", "alertOn"] as const;

type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;
type Problems = Partial<Record<Field, Problem>>;
type Teams = Awaited<ReturnType<typeof listTeamOptions>>;

const DEFAULTS: Values = {
	name: "",
	kind: "hono",
	team: "",
	teamName: "",
	email: "",
	environment: "production",
	alertOn: "default",
};

const css = raw(`
ol.steps { list-style: decimal; padding-left: 1.5rem; }
ol.steps > li { padding-left: 4px; }
.members li { padding: 4px 0; }
.members .act { margin: 4px 0 8px; }
.hooks li { padding: 8px 0; border-top: 1px solid currentColor; }
.hooks span { display: block; }
.hook-acts { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
.hook-acts .ctl { border-color: var(--ink); color: var(--ink); }
main > h2 { margin-top: 32px; }
.unregistered { margin-top: 32px; }
.privacy .choice, .kind .choice { margin-bottom: 12px; }
.kind .note { margin: -8px 0 12px 36px; }
.unreg li { padding: 8px 0; border-top: 1px solid currentColor; }
.unreg .t { display: block; font-weight: 800; }
.unreg .meta { display: flex; flex-wrap: wrap; gap: 4px 16px; }
@supports selector(:has(*)) {
	.team:has(select):not(:has(option[value="new"]:checked)) .newteam { display: none; }
}
`);

const page = (title: string, content: Content, extra: { button?: boolean; active?: "apps" } = {}) =>
	shell({ title, active: "apps", css, content, ...extra });

const code = (text: string) => html`<pre>${text}</pre>`;

function textField(
	id: Field,
	label: string,
	hint: string,
	values: Values,
	problems: Problems,
	extra = ""
): Content {
	return html`<div class="field">
<label for="${id}">${label}</label>
<p class="hint" id="${id}-hint">${hint}</p>
${fieldError(id, problems[id])}
<input type="text" id="${id}" name="${id}" value="${values[id]}" ${describedBy(id, problems[id])}${raw(extra)}>
</div>`;
}

function choices(
	id: Field,
	legend: string,
	options: [value: string, label: string | Content, note?: Content][],
	values: Values,
	problems: Problems
): Content {
	return html`<fieldset class="${id}" role="radiogroup" ${describedBy(id, problems[id], false)}>
<legend>${legend}</legend>
${fieldError(id, problems[id])}
${options.map(
	([value, label, note]) =>
		html`<label class="choice"><input type="radio" id="${id}-${value}" name="${id}" value="${value}"${
			values[id] === value ? raw(" checked") : ""
		}${note ? html` aria-describedby="${id}-${value}-note"` : ""}><span>${label}</span></label>${
			note ? html`<p class="note" id="${id}-${value}-note">${note}</p>` : ""
		}`
)}
</fieldset>`;
}

const FIELD_TARGET: Record<Field, (teams: Teams) => string> = {
	name: () => "name",
	kind: () => "kind-hono",
	team: (teams) => (teams.length > 0 ? "team" : "teamName"),
	teamName: () => "teamName",
	email: () => "email",
	environment: () => "environment",
	alertOn: () => "alertOn-first",
};

function summary(problems: Problems, teams: Teams): Content | "" {
	return errorSummary(
		FIELDS.flatMap((field): [string, Problem][] => {
			const problem = problems[field];
			return problem ? [[FIELD_TARGET[field](teams), problem]] : [];
		})
	);
}

function teamBlock(teams: Teams, values: Values, problems: Problems): Content {
	const select = teams.length
		? html`<div class="field">
<label for="team">Team</label>
<p class="hint" id="team-hint">The people who get alerts for this app.</p>
${fieldError("team", problems.team)}
<select id="team" name="team" ${describedBy("team", problems.team)}>
${teams.map(
	({ id, name }) =>
		html`<option value="${id}"${(values.team || teams[0].id) === id ? raw(" selected") : ""}>${name}</option>`
)}
<option value="${NEW_TEAM}"${values.team === NEW_TEAM ? raw(" selected") : ""}>A new team</option>
</select>
</div>`
		: "";
	return html`<div class="team">
${select}
<div class="newteam">
${textField("teamName", "New team name", teams.length ? "For example Platform." : "The people who get alerts for this app, for example Platform.", values, problems, ' autocomplete="off"')}
${textField("email", "First email address", "They must confirm by email before they get alerts. We send them a link when you connect the app.", values, problems, ' autocomplete="off"')}
</div>
</div>`;
}

const KINDS: [value: string, name: string, about: string][] = [
	[
		"hono",
		"A Cloudflare Worker that uses Hono",
		"In the same Cloudflare account as Flarebell. No keys needed.",
	],
	[
		"js",
		"Any other JavaScript or TypeScript server",
		"Node, Bun, Deno, serverless functions, or a Worker without Hono.",
	],
	["other", "Another language", "Your app signs in and sends errors over HTTP."],
];

export function renderForm(
	teams: Teams,
	canSign: boolean,
	values: Values = DEFAULTS,
	problems: Problems = {}
): Content {
	return page(
		"Connect an app",
		html`${summary(problems, teams)}
<form class="stack" method="post" action="/admin/apps" novalidate>
${textField("name", "App name", "The app must report under this same name, for example my-api. Capitals don't matter.", values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"kind",
	"What kind of app is it?",
	KINDS.map(([value, name, about]) => [
		value,
		html`<strong>${name}.</strong> ${about}`,
		value === "hono" || canSign
			? undefined
			: html`It can't report until Flarebell has a signing key. <a href="${SIGNING_URL}">How to add one</a>`,
	]),
	values,
	problems
)}
${teamBlock(teams, values, problems)}
${textField("environment", "Environment", "Errors from other environments won't send alerts.", values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"alertOn",
	"When to alert",
	[
		["first", "On the first error"],
		["default", "After 5 of the same error in 5 minutes"],
	],
	values,
	problems
)}
<div class="actions">
<button class="btn" type="submit">Connect app</button>
<a href="/admin/apps">Cancel</a>
</div>
</form>`
	);
}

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

export function renderList(apps: AppRow[], unregistered: UnregisteredRow[] = []): Content {
	return page(
		"Apps",
		html`${apps.length || unregistered.length ? html`<p class="note">All times are in UTC.</p>` : ""}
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
	testProblem?: string;
	privacySaved?: boolean;
	projectSaved?: boolean;
	project?: { typed: string; problem: string };
	query?: Record<string, string>;
}

function emailNotice(code: EmailCode | undefined): Content | "" {
	if (!code) return "";
	if (code === "already" || code === "untold") {
		return html`<div class="notice" role="status"><h2>Already confirmed</h2><p>${ALREADY_CONFIRMED[code]}</p></div>`;
	}
	return code === "sent"
		? html`<div class="notice" role="status"><h2>Confirmation email sent</h2><p>If it doesn't arrive, check Junk and, on Microsoft 365, quarantine.</p></div>`
		: html`<div class="notice"><h2>Confirmation email not sent</h2><p>${code === "soon" ? "" : "The confirmation email could not be sent. "}${NOT_SENT[code]}</p></div>`;
}

function status(app: App): Content {
	return html`<h2>Status</h2>
<dl>
<dt>Last heard from</dt><dd>${app.lastHeardAt ? time(app.lastHeardAt) : "Waiting to hear from it"}</dd>
</dl>
${
	app.lastHeardAt
		? ""
		: html`<p>${app.integration ? "It shows up here once it asks for a token." : "A Worker only shows up here once it reports an error."}</p>`
}`;
}

function resendForm(app: App, { id, email }: App["members"][number]): Content {
	return html`<form class="act" method="post" action="${appHref(app.id)}/members/${encodeURIComponent(id)}/resend">
<button class="ctl" type="submit">Send a new link<span class="sr"> to ${email}</span></button>
</form>`;
}

function testAlert(app: App, problem: string | undefined): Content {
	const { lastTest } = app;
	return html`<h2>Send a test alert</h2>
${problem ? html`<div class="notice" role="alert"><p>${problem}</p></div>` : ""}
${
	app.members.some((m) => m.confirmed)
		? html`<form class="act" method="post" action="${appHref(app.id)}/test">
<button class="ctl" type="submit" aria-describedby="test-hint">Send a test email</button>
<p id="test-hint">Sends a test email to everyone confirmed on the team. It doesn't check that the app can report errors.</p>
</form>`
		: html`<p>No one on the team has confirmed yet, so there is no one to send a test to.</p>`
}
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
}`;
}

function nobody(app: App): Content | "" {
	if (app.members.some((m) => m.confirmed)) return "";
	// A team with a webhook has someone to tell, unless it is failing.
	if (app.webhooks.some((hook) => hook.lastError)) {
		return html`<div class="notice"><p><strong>A webhook is failing</strong>, and no one on this app's team gets email. See Webhooks below.</p></div>`;
	}
	if (app.webhooks.length) return "";
	return html`<div class="notice"><p><strong>Nobody gets alerts</strong> for this app.</p>
<p>${
		app.members.length
			? "No one on the team has confirmed their address yet. Ask them to open the link in their confirmation email. If it has expired or never arrived, press Send a new link under Members below. The old link then stops working."
			: html`No one is on this app's team. <a href="${teamHref(app.teamId)}">Add someone to ${app.team}</a>`
	}</p></div>`;
}

function people(app: App): Content {
	return html`<h2>Who gets alerts</h2>
<dl>
<dt>Team</dt><dd><a href="${teamHref(app.teamId)}">${app.team}</a></dd>
<dt>Environments</dt><dd>${app.environments.join(", ")}</dd>
<dt>Alerts</dt><dd>${ruleSentence(app.mainRule)}${app.groups ? html`<br>And ${plural(app.groups, "group")} for some errors.` : ""}</dd>
</dl>
<a class="link" href="${appHref(app.id)}/alerts">Change alert settings</a>
<h3>Members</h3>
${
	app.members.length
		? html`<ul class="members">${app.members.map(
				(m) => html`<li>${m.email}: ${personStatus(m)}${m.confirmed ? "" : resendForm(app, m)}</li>`
			)}</ul>`
		: html`<p>No one is on this team yet.</p>`
}
${app.members.some((m) => !m.confirmed) ? html`<p>If a confirmation email hasn't arrived, check Junk and, on Microsoft 365, quarantine.</p>` : ""}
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
	return html`<h2>Connect your Worker</h2>
<p>This is for Hono apps running in the same Cloudflare account as Flarebell. For any other app, see <a href="${DOCS_URL}/connect/#send-errors-over-the-http-api">Send errors over the HTTP API</a>.</p>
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
	return html`<h2>Connect your app</h2>
${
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

function renderSetup(app: App, env: AdminEnv["Bindings"], notes: Notes): Content {
	return page(
		app.name,
		html`${notes.keyProblem ? errorSummary([[(app.integration?.keys.length ?? 0) < MAX_KEYS ? "publicKey" : "publicKey-error", { message: notes.keyProblem }]]) : ""}
${emailNotice(notes.email)}
${notes.privacySaved ? html`<div class="notice" role="status"><p>Privacy level saved.</p></div>` : ""}
${notes.projectSaved ? html`<div class="notice" role="status"><p>Project saved.</p></div>` : ""}
${webhookNotice(app, notes.query ?? {})}
<p class="note">All times are in UTC.</p>
${nobody(app)}
${status(app)}
${people(app)}
${testAlert(app, notes.testProblem)}
${privacyForm(app)}
${agentForm(app, env, notes.project)}
${app.integration ? outsideSteps(app, env, notes) : workerSteps(app)}`
	);
}

export const appPages = new Hono<AdminEnv>();

appPages.use(...pageHeaders);

for (const guard of formGuards) appPages.post("*", guard);

appPages.get("/", async (c) => {
	const ctx = ctxOf(c);
	return c.html(renderList(await listApps(ctx), await listUnregistered(ctx)));
});

appPages.get("/new", async (c) => {
	const name = (c.req.query("name") ?? "").trim().slice(0, 100);
	return c.html(
		renderForm(await listTeamOptions(ctxOf(c)), !!c.env.TOKEN_SIGNING_KEY, { ...DEFAULTS, name })
	);
});

appPages.post("/", async (c) => {
	const ctx = ctxOf(c);
	const body = await c.req.parseBody();
	const values = Object.fromEntries(
		FIELDS.map((field) => [field, formText(body, field, field === "team" ? NEW_TEAM : "")])
	) as Values;
	try {
		const { serviceId, email } = await connectApp(ctx, values);
		return c.redirect(
			`${appHref(serviceId)}${email && email !== "sent" ? `?email=${email}` : ""}`,
			303
		);
	} catch (err) {
		const problems: Problems = {};
		let status: 409 | 422 = 422;
		if (err instanceof ValidationError) {
			for (const { field, message } of err.issues) problems[field as Field] = { message };
		} else if (err instanceof ConnectConflict) {
			status = 409;
			problems[err.field] = err.serviceId
				? {
						message: "An app with this name is already connected.",
						link: { href: appHref(err.serviceId), text: "Open its setup page" },
					}
				: { message: "A team with this name already exists. Choose it from the list." };
		} else throw err;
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
	const app = await getApp(ctxOf(c), serviceId);
	if (!app) return c.html(renderMissingApp(), 404);
	const email = readEmailCode(c.req.query("email"));
	const privacySaved = c.req.query("saved") === "privacy";
	const projectSaved = c.req.query("saved") === "project";
	const keyAdded = c.req.query("saved") === "key";
	const query = c.req.query();
	return c.html(
		renderSetup(app, c.env, { ...notes, email, privacySaved, projectSaved, keyAdded, query }),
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
		return c.redirect(appHref(serviceId), 303);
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
	return c.redirect(`${appHref(serviceId)}${code ? `?email=${code}` : ""}`, 303);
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
