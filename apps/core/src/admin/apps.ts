import { PRIVACY_LEVELS, type PrivacyLevel } from "@flarebell/shared";
import { type Context, Hono } from "hono";
import { html, raw } from "hono/html";
import { DEFAULT_ORG_ID } from "../db/schema";
import { listUnregistered, type UnregisteredRow } from "../services/activity";
import { type App, type AppRow, getApp, listApps, listTeamOptions } from "../services/apps";
import { ConnectConflict, connectApp, NEW_TEAM } from "../services/connect";
import { ConflictError, NotFoundError, ValidationError } from "../services/errors";
import { AddKey, addKey } from "../services/integrations";
import { PLAN_RESTRICTED, updateMember } from "../services/members";
import { UpdateService, updateService } from "../services/services";
import { NoConfirmedMembers, sendTestAlert, TestTooSoon } from "../services/test-alert";
import type { AdminEnv } from "./access";
import { type Content, formGuards, pageHeaders, shell, time } from "./layout";

const MIDDLEWARE_URL = "https://github.com/TAJD/flarebell/blob/main/middleware/hono.ts";
const CLIENT_URL = "https://github.com/TAJD/flarebell/blob/main/middleware/client.ts";
const DOCS_URL = "https://tajd.github.io/flarebell";
const CLIENT_DOCS_URL = `${DOCS_URL}/send-typescript/`;
const SEND_URL = `${DOCS_URL}/send-other/`;
const SIGNING_URL = `${DOCS_URL}/deploy/#8-optional-let-apps-outside-cloudflare-send-errors`;
const FIELDS = ["name", "runsOn", "team", "teamName", "email", "environment", "alertOn"] as const;

type Field = (typeof FIELDS)[number];
type Values = Record<Field, string>;
type Problem = { message: string; link?: { href: string; text: string } };
type Problems = Partial<Record<Field, Problem>>;
type Teams = Awaited<ReturnType<typeof listTeamOptions>>;

const DEFAULTS: Values = {
	name: "",
	runsOn: "worker",
	team: "",
	teamName: "",
	email: "",
	environment: "production",
	alertOn: "default",
};

const css = raw(`
.app { display: block; min-height: 44px; padding: 16px; background: #f4d320; color: #43271c; text-decoration: none; }
.app .t { display: block; font-size: 20px; font-weight: 800; line-height: 1.2; }
.app .meta { display: flex; flex-wrap: wrap; gap: 4px 16px; margin-top: 8px; }
ol.steps { list-style: decimal; padding-left: 1.5rem; }
ol.steps > li { padding-left: 4px; }
.members li { padding: 4px 0; }
.members .act { margin: 4px 0 8px; }
main > h2 { margin-top: 32px; }
.unregistered { margin-top: 32px; }
.privacy .choice { margin-bottom: 12px; }
.unreg li { padding: 8px 0; border-top: 1px solid currentColor; }
.unreg .t { display: block; font-weight: 800; }
.unreg .meta { display: flex; flex-wrap: wrap; gap: 4px 16px; }
@supports selector(:has(*)) {
	.team:has(select):not(:has(option[value="new"]:checked)) .newteam { display: none; }
}
`);

const page = (title: string, content: Content, extra: { button?: boolean; active?: "apps" } = {}) =>
	shell({ title, active: "apps", css, content, ...extra });

const setupHref = (id: string) => `/admin/apps/${encodeURIComponent(id)}`;

const code = (text: string) => html`<pre>${text}</pre>`;

const errorText = ({ message, link }: Problem) =>
	html`<strong>Error:</strong> ${message}${link ? html` <a href="${link.href}">${link.text}</a>` : ""}`;

function fieldError(id: string, problem: Problem | undefined): Content | "" {
	return problem ? html`<p class="err" id="${id}-error">${errorText(problem)}</p>` : "";
}

const describedBy = (id: string, problem: unknown, hint = true) => {
	const ids = [hint && `${id}-hint`, problem && `${id}-error`].filter(Boolean).join(" ");
	return raw(`${ids ? `aria-describedby="${ids}"` : ""}${problem ? ' aria-invalid="true"' : ""}`);
};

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
	options: [string, string][],
	values: Values,
	problems: Problems
): Content {
	return html`<fieldset role="radiogroup" ${describedBy(id, problems[id], false)}>
<legend>${legend}</legend>
${fieldError(id, problems[id])}
${options.map(
	([value, label]) =>
		html`<label class="choice"><input type="radio" id="${id}-${value}" name="${id}" value="${value}"${
			values[id] === value ? raw(" checked") : ""
		}>${label}</label>`
)}
</fieldset>`;
}

const FIELD_TARGET: Record<Field, (teams: Teams) => string> = {
	name: () => "name",
	runsOn: () => "runsOn-worker",
	team: (teams) => (teams.length > 0 ? "team" : "teamName"),
	teamName: () => "teamName",
	email: () => "email",
	environment: () => "environment",
	alertOn: () => "alertOn-first",
};

function summary(problems: Problems, teams: Teams): Content | "" {
	const items = FIELDS.flatMap((field) => {
		const problem = problems[field];
		return problem
			? [html`<li><a href="#${FIELD_TARGET[field](teams)}">${problem.message}</a></li>`]
			: [];
	});
	if (items.length === 0) return "";
	return html`<div class="summary" role="group" aria-labelledby="summary-title" tabindex="-1" autofocus>
<h2 id="summary-title">There is a problem</h2>
<ul>${items}</ul>
</div>`;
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

export function renderForm(
	teams: Teams,
	values: Values = DEFAULTS,
	problems: Problems = {}
): Content {
	return page(
		"Connect an app",
		html`${summary(problems, teams)}
<form class="stack" method="post" action="/admin/apps" novalidate>
${textField("name", "App name", "The name the app will report under, for example my-api.", values, problems, ' spellcheck="false" autocomplete="off"')}
${choices(
	"runsOn",
	"Where it runs",
	[
		["worker", "A Cloudflare Worker in this account"],
		["elsewhere", "Anywhere else"],
	],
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
	return html`<li><a class="app" href="${setupHref(app.id)}">
<span class="t">${app.name}</span>
<span class="meta">
${app.alertsSomeone ? "" : html`<span><strong>Nobody gets alerts</strong></span>`}
${app.switchedOff ? html`<span><strong>Alerts are switched off</strong></span>` : ""}
<span>Team: ${app.team}</span>
<span>Alerts from: ${app.environments.join(", ")}</span>
<span>${app.outside ? "Outside Cloudflare" : "Cloudflare Worker"}</span>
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
}`,
		{ button: true }
	);
}

const NOT_SENT = {
	restricted:
		"On the Workers Free plan, Cloudflare only delivers to addresses verified in your account. Add the address as a destination in Email Routing, then press Send a new link.",
	failed: "Check your email settings, then press Send a new link.",
};

type EmailCode = "sent" | keyof typeof NOT_SENT;

interface Notes {
	email?: EmailCode;
	keyProblem?: string;
	testProblem?: string;
	privacySaved?: boolean;
}

function emailNotice(code: EmailCode | undefined): Content | "" {
	if (!code) return "";
	return code === "sent"
		? html`<div class="notice" role="status"><h2>Confirmation email sent</h2><p>If it doesn't arrive, check Junk and, on Microsoft 365, quarantine.</p></div>`
		: html`<div class="notice"><h2>Confirmation email not sent</h2><p>The confirmation email could not be sent. ${NOT_SENT[code]}</p></div>`;
}

function alertWords(after: App["alertAfter"]): string {
	if (after === "never") return "Never. Alerts are switched off for this app.";
	if (after === "some-routes")
		return "Only for some routes. Alerts are switched off for the rest of this app.";
	const { count, windowMin } = after;
	return count === 1
		? "On the first error"
		: `After ${count} of the same error in ${windowMin} ${windowMin === 1 ? "minute" : "minutes"}`;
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
	return html`<form class="act" method="post" action="${setupHref(app.id)}/members/${encodeURIComponent(id)}/resend">
<button class="ctl" type="submit">Send a new link<span class="sr"> to ${email}</span></button>
</form>`;
}

function testAlert(app: App, problem: string | undefined): Content {
	const { lastTest } = app;
	return html`<h2>Send a test alert</h2>
${problem ? html`<div class="notice" role="alert"><p>${problem}</p></div>` : ""}
${
	app.members.some((m) => m.confirmed)
		? html`<form class="act" method="post" action="${setupHref(app.id)}/test">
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
	return html`<div class="notice"><p><strong>Nobody gets alerts</strong> for this app.</p>
<p>${
		app.members.length
			? "No one on the team has confirmed their address yet. Ask them to open the link in their confirmation email. If it has expired or never arrived, press Send a new link under Members below. The old link then stops working."
			: "No one is on this app's team. Add someone with the admin API."
	}</p></div>`;
}

function people(app: App): Content {
	return html`<h2>Who gets alerts</h2>
<dl>
<dt>Team</dt><dd>${app.team}</dd>
<dt>Environments</dt><dd>${app.environments.join(", ")}</dd>
<dt>Alerts</dt><dd>${alertWords(app.alertAfter)}</dd>
</dl>
<h3>Members</h3>
${
	app.members.length
		? html`<ul class="members">${app.members.map(
				(m) =>
					html`<li>${m.email}: ${m.confirmed ? "Confirmed" : "Waiting for them to confirm"}${m.confirmed ? "" : resendForm(app, m)}</li>`
			)}</ul>`
		: html`<p>No one is on this team yet.</p>`
}
${app.members.some((m) => !m.confirmed) ? html`<p>If a confirmation email hasn't arrived, check Junk and, on Microsoft 365, quarantine.</p>` : ""}`;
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
<form class="stack privacy" method="post" action="${setupHref(app.id)}/privacy">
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
<button class="btn" type="submit">Save privacy level</button>
</form>`;
}

function workerSteps(app: App): Content {
	const [environment = "production"] = app.environments;
	const options =
		environment === "production"
			? `{ service: ${JSON.stringify(app.name)} }`
			: `{ service: ${JSON.stringify(app.name)}, environment: () => ${JSON.stringify(environment)} }`;
	return html`<h2>Connect your Worker</h2>
<p>This is for Hono apps running in the same Cloudflare account as Flarebell. A Worker that doesn't use Hono needs its own code to report errors.</p>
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
	return html`<form class="stack" method="post" action="${setupHref(app.id)}/integrations/${encodeURIComponent(integrationId)}/keys" novalidate>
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
	keyProblem: string | undefined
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
		: html`<div class="notice"><p>Apps outside Cloudflare can't report yet, because Flarebell has no signing key. Do the last step of the Deploy guide, <a href="${SIGNING_URL}">Optional: let apps outside Cloudflare send errors</a>.</p></div>`
}
<ol class="steps">
<li><p>Make a key pair. Run these outside any repository. Git for Windows includes openssl.</p>
${code(`openssl genpkey -algorithm ed25519 -out client-private.pem
openssl pkey -in client-private.pem -pubout -out client-public.pem`)}</li>
<li><p>Add the public key to Flarebell. Paste the public key only, never the private one.</p>
${keys}
${
	integration.keys.length >= 2
		? html`${fieldError("publicKey", keyProblem ? { message: keyProblem } : undefined)}<p>This app has two keys, which is the limit. Remove one with the admin API before adding another.</p>`
		: keyBox(app, integration.id, keyProblem)
}</li>
<li><p>Give the app these settings. Keep the private key in the app's secret store. It never goes to Flarebell.</p>
${code(`FLAREBELL_URL=${base}
FLAREBELL_INTEGRATION_ID=${integration.id}
FLAREBELL_KEY_ID=${newest ? newest.id : "(appears once you add the public key)"}
FLAREBELL_PRIVATE_KEY=(the contents of client-private.pem)`)}</li>
<li><p>Report errors from a TypeScript or JavaScript server by copying <a href="${CLIENT_URL}">${CLIENT_URL}</a> into your app and following <a href="${CLIENT_DOCS_URL}">Use the TypeScript client</a>. For any other language, follow <a href="${SEND_URL}">Use another language</a>.</p></li>
</ol>`;
}

function renderSetup(app: App, env: AdminEnv["Bindings"], notes: Notes): Content {
	return page(
		app.name,
		html`${emailNotice(notes.email)}
${notes.privacySaved ? html`<div class="notice" role="status"><p>Privacy level saved.</p></div>` : ""}
<p class="note">All times are in UTC.</p>
${nobody(app)}
${status(app)}
${people(app)}
${testAlert(app, notes.testProblem)}
${privacyForm(app)}
${app.integration ? outsideSteps(app, env, notes.keyProblem) : workerSteps(app)}`
	);
}

function renderMissing(): Content {
	return page(
		"App not found",
		html`<p>This app doesn't exist. <a href="/admin/apps">Back to all apps</a></p>`
	);
}

export const appPages = new Hono<AdminEnv>();

appPages.use(...pageHeaders);

const ctxOf = (c: Context<AdminEnv>) => ({
	env: c.env,
	orgId: DEFAULT_ORG_ID,
	actor: c.get("actor"),
});

for (const guard of formGuards) appPages.post("*", guard);

const formText = (body: Record<string, unknown>, name: string, fallback = "") =>
	typeof body[name] === "string" ? (body[name] as string) : fallback;

appPages.get("/", async (c) => {
	const ctx = ctxOf(c);
	return c.html(renderList(await listApps(ctx), await listUnregistered(ctx)));
});

appPages.get("/new", async (c) => {
	const name = (c.req.query("name") ?? "").trim().slice(0, 100);
	return c.html(renderForm(await listTeamOptions(ctxOf(c)), { ...DEFAULTS, name }));
});

appPages.post("/", async (c) => {
	const ctx = ctxOf(c);
	const body = await c.req.parseBody();
	const values = Object.fromEntries(
		FIELDS.map((field) => [field, formText(body, field, field === "team" ? NEW_TEAM : "")])
	) as Values;
	try {
		const { serviceId, emailFailure } = await connectApp(ctx, values);
		return c.redirect(
			`${setupHref(serviceId)}${emailFailure ? `?email=${emailFailure}` : ""}`,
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
						link: { href: setupHref(err.serviceId), text: "Open its setup page" },
					}
				: { message: "A team with this name already exists. Choose it from the list." };
		} else throw err;
		return c.html(renderForm(await listTeamOptions(ctx), values, problems), status);
	}
});

async function showSetup(
	c: Context<AdminEnv>,
	serviceId: string,
	notes: Omit<Notes, "email" | "privacySaved"> = {},
	status: 200 | 409 | 422 | 429 = 200
) {
	const app = await getApp(ctxOf(c), serviceId);
	if (!app) return c.html(renderMissing(), 404);
	const code = c.req.query("email");
	const email = code === "sent" || code === "restricted" || code === "failed" ? code : undefined;
	const privacySaved = c.req.query("saved") === "privacy";
	return c.html(renderSetup(app, c.env, { ...notes, email, privacySaved }), status);
}

appPages.get("/:serviceId", (c) => showSetup(c, c.req.param("serviceId")));

appPages.post("/:serviceId/privacy", async (c) => {
	const serviceId = c.req.param("serviceId");
	const body = await c.req.parseBody();
	const parsed = UpdateService.safeParse({ serviceId, privacy: formText(body, "privacy") });
	if (!parsed.success) return showSetup(c, serviceId, {}, 422);
	try {
		await updateService(ctxOf(c), parsed.data);
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissing(), 404);
		throw err;
	}
	return c.redirect(`${setupHref(serviceId)}?saved=privacy`, 303);
});

appPages.post("/:serviceId/test", async (c) => {
	const serviceId = c.req.param("serviceId");
	try {
		await sendTestAlert(ctxOf(c), serviceId);
		return c.redirect(setupHref(serviceId), 303);
	} catch (err) {
		if (err instanceof NotFoundError) return c.html(renderMissing(), 404);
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
	if (!app?.members.some((m) => m.id === memberId)) return c.html(renderMissing(), 404);
	const member = await updateMember(ctx, { teamId: app.teamId, memberId });
	const confirmation = "confirmation" in member ? member.confirmation : undefined;
	let code = "";
	if (confirmation?.sent) code = "?email=sent";
	else if (confirmation) {
		code = confirmation.error === PLAN_RESTRICTED ? "?email=restricted" : "?email=failed";
	}
	return c.redirect(`${setupHref(serviceId)}${code}`, 303);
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
		return c.redirect(setupHref(serviceId), 303);
	} catch (err) {
		if (err instanceof ValidationError) {
			return showSetup(c, serviceId, { keyProblem: err.issues[0].message }, 422);
		}
		if (err instanceof ConflictError)
			return showSetup(c, serviceId, { keyProblem: err.message }, 409);
		if (err instanceof NotFoundError) return c.html(renderMissing(), 404);
		throw err;
	}
});
