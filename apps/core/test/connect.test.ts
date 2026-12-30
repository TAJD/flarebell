import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogRow, ServiceRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { emails, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
const PRIVATE_PREFIX = "That's the private key.";

let token: string;
let counter = 0;

const unique = (prefix: string) => `${prefix}-${counter++}`;

type Form = Record<string, string>;

interface Options {
	form?: Form;
	body?: string;
	headers?: Record<string, string>;
	signedIn?: boolean;
	origin?: string | null;
	env?: Env;
}

async function call(method: string, path: string, options: Options = {}) {
	const headers: Record<string, string> = { ...options.headers };
	if (options.signedIn !== false) headers["Cf-Access-Jwt-Assertion"] = token;
	let body = options.body;
	if (options.form) {
		body = new URLSearchParams(options.form).toString();
		headers["Content-Type"] ??= "application/x-www-form-urlencoded";
	}
	if (method === "POST" && options.origin !== null) headers.Origin = options.origin ?? ORIGIN;
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, { method, headers, body, redirect: "manual" }),
		options.env ?? env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { res, text: await res.text() };
}

const get = (path: string, options?: Options) => call("GET", path, options);
const post = (path: string, form: Form, options: Options = {}) =>
	call("POST", path, { form, ...options });

const validForm = (extra: Form = {}): Form => ({
	name: unique("app"),
	kind: "hono",
	team: "new",
	teamName: unique("Team"),
	email: "oncall@example.test",
	environment: "production",
	alertOn: "default",
	...extra,
});

const rows = async <T>(sql: string, ...args: unknown[]) =>
	(
		await env.DB.prepare(sql)
			.bind(...args)
			.all<T>()
	).results;
const count = async (table: string) =>
	(await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first<{ n: number }>())?.n;

const TABLES = [
	"audit_log",
	"integration_keys",
	"integrations",
	"rules",
	"team_members",
	"services",
	"teams",
] as const;

const escapeHtml = (text: string) =>
	text
		.replaceAll("&", "&amp;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&#39;");

const pem = (der: ArrayBuffer, label: string) =>
	`-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))
		.match(/.{1,64}/g)
		?.join("\n")}\n-----END ${label}-----\n`;

async function keyPair() {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	return {
		publicKey: pem(
			(await crypto.subtle.exportKey("spki", pair.publicKey)) as ArrayBuffer,
			"PUBLIC KEY"
		),
		privateKey: pem(
			(await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer,
			"PRIVATE KEY"
		),
	};
}

async function connect(extra: Form = {}) {
	const form = validForm(extra);
	const { res } = await post("/admin/apps", form);
	expect(res.status).toBe(303);
	const path = res.headers.get("Location") as string;
	return { form, path, id: path.split("/")[3].split("?")[0] };
}

async function outside(extra: Form = {}) {
	const app = await connect({ kind: "js", ...extra });
	const [integration] = await rows<{ id: string }>("SELECT id FROM integrations");
	return {
		...app,
		integration: integration.id,
		keys: `${app.path}/integrations/${integration.id}/keys`,
	};
}

const ids = (html: string) => [...html.matchAll(/ id="([^"]*)"/g)].map((m) => m[1]);

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1h")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
		String(input) === `${ISSUER}/cdn-cgi/access/certs`
			? Response.json({ keys: [jwk] })
			: new Response("down", { status: 500 })
	);
});

beforeEach(async () => {
	await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
	await emails.reset();
});

afterEach(() => {
	vi.restoreAllMocks();
	vi.spyOn(globalThis, "fetch");
});

describe("connecting a Worker to an existing team", () => {
	it("creates the app only, with no rule and no email", async () => {
		await seedService("existing");
		const { res } = await post(
			"/admin/apps",
			validForm({ name: "my-api", team: "team-existing", teamName: "", email: "" })
		);
		expect(res.status).toBe(303);
		const [service] = await rows<ServiceRow>("SELECT * FROM services WHERE name = ?", "my-api");
		expect(res.headers.get("Location")).toBe(`/admin/apps/${service.id}`);
		expect(service).toMatchObject({
			org_id: "default",
			team_id: "team-existing",
			worker_script: null,
			alert_environments_json: '["production"]',
		});
		expect(await count("rules")).toBe(0);
		expect(await count("integrations")).toBe(0);
		expect(await count("teams")).toBe(1);
		expect(await count("team_members")).toBe(0);
		expect(await emails.sent()).toEqual([]);
		const audit = await rows<AuditLogRow>("SELECT * FROM audit_log");
		expect(audit.map((a) => [a.action, a.actor])).toEqual([["service.create", "admin@x.test"]]);
	});
	it("starts alerts at once for a new team's person who confirmed on another team", async () => {
		await connect({ email: "known@example.test" });
		await env.DB.prepare("UPDATE team_members SET verified_at = 1").run();
		await emails.reset();
		const { path } = await connect({ email: "known@example.test", name: "second-app" });
		expect(path).toMatch(/\?email=already$/);
		const { text } = await get(path);
		expect(text).toContain("Their alerts start now, because they&#39;ve already confirmed");
		expect(text).toContain("known@example.test gets the alerts.");
		const sent = await emails.sent();
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toContain("Its apps: second-app.");
	});

	it("clears the cached service config", async () => {
		await seedService("existing");
		const key = "service:default:cached-app";
		await env.KV.put(key, JSON.stringify({ config: null }));
		await post("/admin/apps", validForm({ name: "cached-app", team: "team-existing" }));
		expect(await env.KV.get(key)).toBeNull();
	});

	it("alerts on the first error with a rule that has count 1", async () => {
		await seedService("existing");
		const { id } = await connect({ team: "team-existing", alertOn: "first" });
		const rules = await rows<{ service_id: string; params_json: string; route_pattern: null }>(
			"SELECT * FROM rules"
		);
		expect(rules).toHaveLength(1);
		expect(rules[0]).toMatchObject({ service_id: id, route_pattern: null });
		expect(JSON.parse(rules[0].params_json)).toEqual({ count: 1, windowMin: 5 });
		const actions = (await rows<AuditLogRow>("SELECT action FROM audit_log ORDER BY rowid")).map(
			(a) => a.action
		);
		expect(actions).toEqual(["service.create", "rule.create"]);
	});

	it("lists only the chosen environment as alerting", async () => {
		await seedService("existing");
		const { id } = await connect({ team: "team-existing", environment: "staging" });
		const [service] = await rows<ServiceRow>("SELECT * FROM services WHERE id = ?", id);
		expect(service.alert_environments_json).toBe('["staging"]');
	});
});

describe("connecting an app outside Cloudflare with a new team", () => {
	it("creates the team, member, service, rule and integration with their audit entries", async () => {
		const form = validForm({
			name: "billing",
			kind: "js",
			teamName: "Platform",
			email: "Oncall@Example.test",
			alertOn: "first",
		});
		const { res } = await post("/admin/apps", form);
		expect(res.status).toBe(303);
		const [service] = await rows<{ id: string; team_id: string }>("SELECT * FROM services");
		expect(res.headers.get("Location")).toBe(`/admin/apps/${service.id}`);
		const [team] = await rows<{ id: string; name: string }>("SELECT * FROM teams");
		expect(team.name).toBe("Platform");
		expect(service.team_id).toBe(team.id);
		const [member] = await rows<{ email: string; verified_at: number | null; team_id: string }>(
			"SELECT * FROM team_members"
		);
		expect(member).toMatchObject({
			email: "oncall@example.test",
			verified_at: null,
			team_id: team.id,
		});
		const [integration] = await rows<{ service_id: string; environment: string; enabled: number }>(
			"SELECT * FROM integrations"
		);
		expect(integration).toMatchObject({
			service_id: service.id,
			environment: "production",
			enabled: 1,
		});
		expect(await count("rules")).toBe(1);
		const audit = await rows<AuditLogRow>("SELECT * FROM audit_log ORDER BY rowid");
		expect(audit.map((a) => a.action)).toEqual([
			"team.create",
			"member.add",
			"service.create",
			"rule.create",
			"integration.create",
		]);
		expect(new Set(audit.map((a) => a.actor))).toEqual(new Set(["admin@x.test"]));
	});

	it("sends the confirmation email and says nothing is wrong", async () => {
		const { path } = await connect({ teamName: "Platform", email: "oncall@example.test" });
		expect(path).not.toContain("?");
		const sent = await emails.sent();
		expect(sent).toHaveLength(1);
		expect(sent[0].to).toBe("oncall@example.test");
		expect(sent[0].text).toContain("Platform");
		expect(sent[0].text).toMatch(/Confirm my address: https:\/\/flarebell\.test\/verify\//);
		expect((await get(path)).text).not.toContain("Confirmation email not sent");
	});

	it.each([
		["E_RECIPIENT_PLAN_RESTRICTED", "restricted", "only delivers to addresses verified"],
		["E_OTHER", "failed", "Check your email settings"],
	])("keeps the app and says why when the email fails (%s)", async (errorCode, query, reason) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const failing = {
			...env,
			EMAIL: {
				send: () => Promise.reject(Object.assign(new Error("secret detail"), { code: errorCode })),
			},
		} as unknown as Env;
		const form = validForm({ email: "oncall@example.test" });
		const { res } = await post("/admin/apps", form, { env: failing });
		expect(res.status).toBe(303);
		const location = res.headers.get("Location") as string;
		expect(location).toMatch(new RegExp(`^/admin/apps/[^?]+\\?email=${query}$`));
		expect(location).not.toContain("example.test");
		expect(await count("services")).toBe(1);
		expect(await count("team_members")).toBe(1);
		const page = (await get(location)).text;
		expect(page).toContain("Confirmation email not sent");
		expect(page).toContain(reason);
		expect(page).not.toContain("secret detail");
	});

	it("ignores an unknown email code in the address", async () => {
		const { id } = await connect();
		const { text } = await get(`/admin/apps/${id}?email=oncall@example.test`);
		expect(text).not.toContain("Confirmation email not sent");
	});
});

describe("all or nothing", () => {
	const snapshot = async () =>
		Object.fromEntries(await Promise.all(TABLES.map(async (t) => [t, await count(t)])));

	it("leaves nothing behind when the app name is taken", async () => {
		await seedService("existing");
		await env.DB.prepare("UPDATE services SET name = 'taken' WHERE id = 'existing'").run();
		const before = await snapshot();
		const { res, text } = await post(
			"/admin/apps",
			validForm({ name: "taken", kind: "js", alertOn: "first" })
		);
		expect(res.status).toBe(409);
		expect(text).toContain("An app with this name is already connected.");
		expect(text).toContain('<a href="/admin/apps/existing">Open its setup page</a>');
		expect(await snapshot()).toEqual(before);
		expect(await emails.sent()).toEqual([]);
	});

	it("treats a name in other capitals as taken", async () => {
		const first = await connect({ name: "Demo-Shop" });
		const before = await snapshot();
		const { res, text } = await post("/admin/apps", validForm({ name: "demo-shop" }));
		expect(res.status).toBe(409);
		expect(text).toContain(`<a href="/admin/apps/${first.id}">Open its setup page</a>`);
		expect(await snapshot()).toEqual(before);
	});

	it("creates one app when its name is sent in two spellings at once", async () => {
		const results = await Promise.all(
			["Double", "double"].map((name) => post("/admin/apps", validForm({ name })))
		);
		expect(results.map(({ res }) => res.status).sort()).toEqual([303, 409]);
		expect(await count("services")).toBe(1);
	});

	it("leaves nothing behind when the team name is taken", async () => {
		await seedService("existing");
		const before = await snapshot();
		const { res, text } = await post(
			"/admin/apps",
			validForm({ teamName: "team-existing", kind: "js", alertOn: "first" })
		);
		expect(res.status).toBe(409);
		expect(text).toContain("A team with this name already exists. Choose it from the list.");
		expect(text).toContain('<a href="#teamName">');
		expect(await snapshot()).toEqual(before);
	});

	it("creates one app when the same form is sent twice at once", async () => {
		const form = validForm({ name: "double", kind: "js", alertOn: "first" });
		const results = await Promise.all([post("/admin/apps", form), post("/admin/apps", form)]);
		expect(results.map(({ res }) => res.status).sort()).toEqual([303, 409]);
		expect(await count("services")).toBe(1);
		expect(await count("teams")).toBe(1);
		expect(await count("team_members")).toBe(1);
		expect(await count("integrations")).toBe(1);
		expect(await count("rules")).toBe(1);
	});
});

describe("the form", () => {
	it("asks for a new team directly when there are no teams", async () => {
		const { res, text } = await get("/admin/apps/new");
		expect(res.status).toBe(200);
		expect(text).not.toContain("<select");
		expect(text).toContain('name="teamName"');
		expect(text).toContain('name="email"');
		expect(text).toContain("They must confirm by email before they get alerts.");
	});

	it("offers existing teams and a new one, with the defaults chosen", async () => {
		await seedService("a");
		await seedService("b");
		const { text } = await get("/admin/apps/new");
		expect(text).toContain('<option value="team-a" selected>team-a</option>');
		expect(text).toContain('<option value="team-b">team-b</option>');
		expect(text).toContain('<option value="new">A new team</option>');
		expect(text).toContain("@supports selector(:has(*))");
		expect(text).toMatch(/id="kind-hono" name="kind" value="hono" checked/);
		expect(text).toMatch(/id="alertOn-default" name="alertOn" value="default" checked/);
		expect(text).toContain('value="production"');
		expect(text).toContain('spellcheck="false"');
		expect(text).toContain("A Cloudflare Worker that uses Hono.");
		expect(text).toContain("After 5 of the same error in 5 minutes");
		expect(text).toContain('<button class="btn" type="submit">Connect app</button>');
		expect(text).toContain('<a href="/admin/apps">Cancel</a>');
	});

	it("says beside the choices that need a signing key if there is none", async () => {
		const note = (kind: string) => `id="kind-${kind}-note">It can't report until Flarebell has`;
		const without = (await get("/admin/apps/new")).text;
		expect(without).not.toContain(note("hono"));
		for (const kind of ["js", "other"]) {
			expect(without).toContain(note(kind));
			expect(without).toContain(`aria-describedby="kind-${kind}-note"`);
		}
		const signing = { ...env, TOKEN_SIGNING_KEY: "a-key" } as Env;
		expect((await get("/admin/apps/new", { env: signing })).text).not.toContain("signing key");
		const refused = await post("/admin/apps", validForm({ name: "" }), { env: signing });
		expect(refused.text).not.toContain("signing key");
	});

	it("has one h1, unique ids, labelled inputs and no header button", async () => {
		await seedService("a");
		const { text } = await get("/admin/apps/new");
		expect(text.match(/<h1>/g)).toHaveLength(1);
		const found = ids(text);
		expect(new Set(found).size).toBe(found.length);
		for (const id of ["name", "team", "teamName", "email", "environment"]) {
			expect(text).toContain(`<label for="${id}">`);
			expect(text).toContain(`aria-describedby="${id}-hint"`);
		}
		expect(text).not.toContain('<a class="btn"');
		expect(text).not.toContain("<script");
		expect(text).toContain('<a class="ctl" href="/admin/apps" aria-current="page">Apps</a>');
	});
});

describe("validation", () => {
	const messages: [string, Form, string, string][] = [
		["a missing name", { name: "  " }, "name", "Enter a name for the app"],
		[
			"a long name",
			{ name: "n".repeat(101) },
			"name",
			"Use 100 characters or fewer for the app name",
		],
		["no kind chosen", { kind: "" }, "kind", "Choose what kind of app it is"],
		["an unknown kind", { kind: "moon" }, "kind", "Choose what kind of app it is"],
		["no team chosen", { team: "" }, "team", "Choose a team, or choose A new team"],
		["a missing new team name", { teamName: " " }, "teamName", "Enter a name for the new team"],
		[
			"a long new team name",
			{ teamName: "t".repeat(101) },
			"teamName",
			"Use 100 characters or fewer for the team name",
		],
		[
			"a bad email",
			{ email: "nobody" },
			"email",
			"Enter an email address, such as name@example.com",
		],
		[
			"no environment",
			{ environment: "" },
			"environment",
			"Enter an environment, such as production",
		],
		[
			"a long environment",
			{ environment: "e".repeat(51) },
			"environment",
			"Use 50 characters or fewer for the environment",
		],
		["no alert choice", { alertOn: "" }, "alertOn", "Choose when to alert"],
	];

	it.each(messages)("explains %s", async (_label, change, field, message) => {
		await seedService("seed");
		const { res, text } = await post("/admin/apps", validForm(change));
		expect(res.status).toBe(422);
		expect(text).toContain(`<strong>Error:</strong> ${message}`);
		expect(text).toMatch(new RegExp(`<a href="#[A-Za-z-]+">${message}</a>`));
		expect(text).toContain('aria-invalid="true"');
		expect(text).toContain(`id="${field}-error"`);
		expect(text).not.toMatch(/Too (small|big)|Invalid input|expected/);
		expect(await count("services")).toBe(1);
		expect(await count("teams")).toBe(1);
	});

	it("shows every problem at once with a summary at the top", async () => {
		const { text } = await post("/admin/apps", {
			name: "",
			kind: "",
			team: "new",
			teamName: "",
			email: "",
			environment: "",
			alertOn: "",
		});
		expect(text.indexOf("There is a problem")).toBeLessThan(text.indexOf("<form"));
		expect(text.match(/<li><a href="#/g)).toHaveLength(6);
		expect(text).toContain('<a href="#kind-hono">Choose what kind of app it is</a>');
		expect(text).toContain('class="summary"');
		expect(text).toContain("autofocus");
	});

	it("only checks the new team fields when a new team is chosen", async () => {
		await seedService("existing");
		const { res } = await post(
			"/admin/apps",
			validForm({ team: "team-existing", teamName: "", email: "not an address" })
		);
		expect(res.status).toBe(303);
	});

	it("keeps everything typed and chosen", async () => {
		await seedService("existing");
		const { res, text } = await post("/admin/apps", {
			name: 'my "app"',
			kind: "js",
			team: "new",
			teamName: "Pay & <Ops>",
			email: "x@example.test",
			environment: "",
			alertOn: "first",
		});
		expect(res.status).toBe(422);
		expect(text).toContain('value="my &quot;app&quot;"');
		expect(text).toContain('value="Pay &amp; &lt;Ops&gt;"');
		expect(text).toContain('value="x@example.test"');
		expect(text).toMatch(/id="kind-js" name="kind" value="js" checked/);
		expect(text).toMatch(/id="alertOn-first" name="alertOn" value="first" checked/);
		expect(text).toContain('<option value="new" selected>A new team</option>');
		expect(text).toMatch(/id="environment-error"/);
	});

	it("refuses a team from another org", async () => {
		await seedService("theirs", "other");
		await seedService("mine");
		const { res, text } = await post("/admin/apps", validForm({ team: "team-theirs" }));
		expect(res.status).toBe(422);
		expect(text).toContain("Choose a team from the list");
		expect(text).not.toContain("team-theirs");
		expect(await count("services")).toBe(2);
	});
});

describe("security", () => {
	it("refuses a form posted from another site, and one with no origin", async () => {
		const form = validForm();
		const cross = await post("/admin/apps", form, { origin: "https://evil.example" });
		const none = await post("/admin/apps", form, { origin: null });
		expect(cross.res.status).toBe(403);
		expect(none.res.status).toBe(403);
		expect(await count("services")).toBe(0);
		expect(await count("teams")).toBe(0);
	});

	it("refuses a cross-site key form too", async () => {
		const { keys } = await outside();
		const { publicKey } = await keyPair();
		const { res } = await post(keys, { publicKey }, { origin: "https://evil.example" });
		expect(res.status).toBe(403);
		expect(await count("integration_keys")).toBe(0);
	});

	it("leaves the JSON API alone", async () => {
		const { res, text } = await call("POST", "/admin/teams", {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ name: "Api team" }),
			origin: null,
		});
		expect(res.status).toBe(201);
		expect(JSON.parse(text).name).toBe("Api team");
	});

	it("accepts only url-encoded forms", async () => {
		for (const type of ["application/json", "multipart/form-data; boundary=x", "text/plain"]) {
			const { res } = await call("POST", "/admin/apps", {
				headers: { "Content-Type": type },
				body: "{}",
			});
			expect(res.status).toBe(415);
		}
		const json = await call("POST", "/admin/apps", {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(validForm()),
		});
		expect(json.res.status).toBe(415);
		expect(await count("services")).toBe(0);
	});

	it("refuses a body over 16 KB", async () => {
		const { res } = await post("/admin/apps", validForm({ name: "x".repeat(20_000) }));
		expect(res.status).toBe(413);
		expect(await count("services")).toBe(0);
	});

	it("needs a sign-in for every page and post", async () => {
		const { id, keys } = await outside();
		for (const path of ["/admin/apps", "/admin/apps/new", `/admin/apps/${id}`]) {
			expect((await get(path, { signedIn: false })).res.status).toBe(401);
		}
		expect((await post("/admin/apps", validForm(), { signedIn: false })).res.status).toBe(401);
		expect((await post(keys, { publicKey: "x" }, { signedIn: false })).res.status).toBe(401);
		expect(await count("services")).toBe(1);
	});

	it("sets a strict CSP and no-store on every page", async () => {
		const { id, keys } = await outside();
		const bad = await post("/admin/apps", validForm({ name: "" }));
		const pages = [
			await get("/admin/apps"),
			await get("/admin/apps/new"),
			await get(`/admin/apps/${id}`),
			await get("/admin/apps/missing"),
			bad,
			await post(keys, { publicKey: "nope" }),
		];
		for (const { res, text } of pages) {
			const csp = res.headers.get("Content-Security-Policy") ?? "";
			for (const part of [
				"default-src 'none'",
				"style-src 'unsafe-inline'",
				"font-src 'self'",
				"img-src 'self'",
				"form-action 'self'",
				"frame-ancestors 'none'",
				"base-uri 'none'",
			]) {
				expect(csp).toContain(part);
			}
			expect(csp).not.toContain("script-src");
			expect(res.headers.get("Cache-Control")).toBe("no-store");
			expect(text).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
			expect(text).toContain(
				'<img src="/favicon.svg" alt="" width="32" height="32"><span class="word">Flarebell</span>'
			);
			expect(text).not.toContain("<script");
			expect(text.match(/<h1>/g)).toHaveLength(1);
			const found = ids(text);
			expect(new Set(found).size).toBe(found.length);
		}
	});
});

describe("the apps list", () => {
	it("lists apps by name with team, environments and where each runs", async () => {
		await connect({ name: "zeta", teamName: "Shop", environment: "staging" });
		await connect({
			name: "alpha",
			kind: "js",
			teamName: "Core",
			environment: "production",
		});
		await seedService("theirs", "other");
		const { res, text } = await get("/admin/apps");
		expect(res.status).toBe(200);
		const names = [...text.matchAll(/<span class="t">(.*?)<\/span>/g)].map((m) => m[1]);
		expect(names).toEqual(["alpha", "zeta"]);
		expect(text).toContain("<span>Team: Core</span>");
		expect(text).toContain("<span>Alerts from: staging</span>");
		expect(text).toContain("<span>Signs in with a key</span>");
		expect(text).toContain("<span>Cloudflare Worker</span>");
		expect(text).toMatch(/<a class="app" href="\/admin\/apps\/[^"]+">/);
		expect(text).not.toContain("theirs");
		expect(text).toContain('<a class="btn" href="/admin/apps/new">Connect an app</a>');
		expect(text).toContain('<a class="ctl" href="/admin/apps" aria-current="page">Apps</a>');
	});

	it("explains an empty list and offers the form", async () => {
		const { text } = await get("/admin/apps");
		expect(text).toContain("No apps are connected yet.");
		expect(text).toContain('<a class="link" href="/admin/apps/new">Connect your first app</a>');
	});
});

describe("the alerts page", () => {
	it("links to the form only from the empty state, and only with no apps", async () => {
		const empty = (await get("/admin/alerts")).text;
		expect(empty).not.toContain('class="btn" href="/admin/apps/new"');
		expect(empty).toContain('<a href="/admin/apps/new">Connect an app</a> to get started.');
		expect(empty).toContain('<a class="ctl" href="/admin/alerts" aria-current="page">Alerts</a>');
		await seedService("svc");
		const withApps = (await get("/admin/alerts")).text;
		expect(withApps).not.toContain("to get started.");
		expect(withApps).not.toContain("/admin/apps/new");
		expect(withApps).toContain('<button class="ctl" type="submit">Apply</button>');
	});
});

describe("the setup page", () => {
	it("shows the team, members and when it alerts for a Worker", async () => {
		const { id } = await connect({ name: "my-api", teamName: "Platform", alertOn: "first" });
		await env.DB.prepare(
			"INSERT INTO team_members (id, org_id, team_id, email, verified_at, created_at) SELECT 'm2', 'default', id, 'done@example.test', 1, 1 FROM teams"
		).run();
		const { res, text } = await get(`/admin/apps/${id}`);
		expect(res.status).toBe(200);
		expect(text).toContain("<h1>my-api</h1>");
		expect(text).toContain(">Platform</a></dd>");
		expect(text).toContain("<dt>Alerts</dt><dd>Alerts on the first error.");
		expect(text).toContain("oncall@example.test: Waiting for them to confirm");
		expect(text).toContain("check Junk and, on Microsoft 365, quarantine");
		expect(text).toContain("done@example.test gets the alerts.");
		expect(text).toContain("<dt>Kind</dt><dd>A Cloudflare Worker that uses Hono</dd>");
		expect(text).toContain("Hono apps running in the same Cloudflare account");
		expect(text).toContain("https://github.com/TAJD/flarebell/blob/main/middleware/hono.ts");
		expect(text).toContain("binding = &quot;CF_VERSION_METADATA&quot;");
		expect(text).toContain("app.use(flarebell({ service: &quot;my-api&quot; }));");
		expect(text).not.toContain("environment: ()");
		expect(text).not.toContain("openssl");
	});

	it("shows the confirmed member and default alerting without the Junk line", async () => {
		const { id } = await connect();
		await env.DB.prepare("UPDATE team_members SET verified_at = 5").run();
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain("<dt>Alerts</dt><dd>Alerts after 5 of the same error in 5 minutes.");
		expect(text).toContain("oncall@example.test gets the alerts.");
		expect(text).not.toContain("quarantine");
	});

	it("shows an existing team's members, or says there are none", async () => {
		await seedService("existing");
		const { id } = await connect({ team: "team-existing" });
		expect((await get(`/admin/apps/${id}`)).text).toContain("No one is on its team.");
	});

	it("adds the environment option when it isn't production", async () => {
		const { id } = await connect({ name: "my-api", environment: "staging" });
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain(
			"app.use(flarebell({ service: &quot;my-api&quot;, environment: () =&gt; &quot;staging&quot; }));"
		);
	});

	it("is an HTML 404 for an unknown app or another org's", async () => {
		await seedService("theirs", "other");
		for (const id of ["missing", "theirs"]) {
			const { res, text } = await get(`/admin/apps/${id}`);
			expect(res.status).toBe(404);
			expect(res.headers.get("Content-Type")).toContain("text/html");
			expect(text).toContain("<h1>App not found</h1>");
		}
	});

	it("escapes an app name that tries to break out of the snippet", async () => {
		const name = `a"b</pre><script>x</script>\\c\${d}'e&f`;
		const { id } = await connect({ name });
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain(`<h1>${escapeHtml(name)}</h1>`);
		expect(text).toContain(`service: ${escapeHtml(JSON.stringify(name))}`);
		expect(text).not.toContain("<script");
		expect(text).not.toContain("</pre><script");
		expect((await get("/admin/apps")).text).toContain(`<span class="t">${escapeHtml(name)}</span>`);
	});
});

describe("setup for an app outside Cloudflare", () => {
	const withKey = { ...env, TOKEN_SIGNING_KEY: "super-secret-signing-key" } as Env;

	it("walks through the key pair, the key box and the settings", async () => {
		const { id, integration } = await outside({ name: "billing", environment: "production" });
		const { text } = await get(`/admin/apps/${id}`, { env: withKey });
		expect(text).toContain("<dt>Kind</dt><dd>Any other JavaScript or TypeScript server</dd>");
		expect(text).toContain("openssl genpkey -algorithm ed25519 -out client-private.pem");
		expect(text).toContain("openssl pkey -in client-private.pem -pubout -out client-public.pem");
		expect(text).toContain("outside any repository");
		expect(text).toContain("Git for Windows includes openssl");
		expect(text).toContain('<label for="publicKey">Public key</label>');
		expect(text).toContain("<textarea");
		expect(text).toContain(">Add public key</button>");
		expect(text).toContain(`action="/admin/apps/${id}/integrations/${integration}/keys"`);
		expect(text).toContain("FLAREBELL_URL=https://flarebell.test\n");
		expect(text).toContain(`FLAREBELL_INTEGRATION_ID=${integration}`);
		expect(text).toContain("FLAREBELL_KEY_ID=(appears once you add the public key)");
		expect(text).toContain("FLAREBELL_PRIVATE_KEY=(the contents of client-private.pem)");
		expect(text).toContain("never goes to Flarebell");
		expect(text).toContain(
			'<a href="https://github.com/TAJD/flarebell/blob/main/middleware/client.ts">https://github.com/TAJD/flarebell/blob/main/middleware/client.ts</a>'
		);
		expect(text).toContain('<a href="https://tajd.github.io/flarebell/send-typescript/">');
		expect(text).not.toContain("send-other");
		expect(text).not.toContain("middleware/hono.ts");
		expect(text).not.toContain("This app can't report yet");
		expect(text).not.toContain("super-secret-signing-key");
		expect(text).not.toContain("wrangler.toml");
	});

	it("points another language to its own guide, not to the client", async () => {
		const { id } = await outside({ kind: "other" });
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain('<a href="https://tajd.github.io/flarebell/send-other/">');
		expect(text).not.toContain("middleware/client.ts");
	});

	it("shows both ways for an app from before the form asked, or from the admin API", async () => {
		const { id } = await outside();
		await env.DB.prepare("UPDATE integrations SET client = NULL").run();
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain("For a JavaScript or TypeScript server, copy");
		expect(text).toContain("For any other language,");
	});

	it("says apps can't report yet when there is no signing key, and never prints one", async () => {
		const { id } = await outside();
		const { text } = await get(`/admin/apps/${id}`);
		expect(text).toContain("This app can't report yet");
		expect(text).toContain(
			"https://tajd.github.io/flarebell/deploy/#8-optional-let-apps-outside-cloudflare-send-errors"
		);
	});

	it("adds a public key, lists it and fills in its ID", async () => {
		const { id, keys } = await outside();
		const { publicKey } = await keyPair();
		const { res } = await post(keys, { publicKey });
		expect(res.status).toBe(303);
		const next = `/admin/apps/${id}?saved=key#key-added`;
		expect(res.headers.get("Location")).toBe(next);
		const [key] = await rows<{ id: string }>("SELECT id FROM integration_keys");
		expect((await get(`/admin/apps/${id}`)).text).not.toContain("Public key added");
		const { text } = await get(next);
		expect(text).toContain('id="key-added"');
		expect(text).toContain(`Key ID ${key.id}, added <time datetime=`);
		expect(text).toContain(`FLAREBELL_KEY_ID=${key.id}`);
		expect(text).not.toContain("appears once you add");
		const audit = await rows<{ action: string }>(
			"SELECT action FROM audit_log WHERE action = 'integration_key.create'"
		);
		expect(audit).toHaveLength(1);
	});

	it("shows the message beside the box for a key that is not a public key", async () => {
		const { keys } = await outside();
		const { res, text } = await post(keys, { publicKey: "nonsense" });
		expect(res.status).toBe(422);
		expect(text).toContain("Paste the whole Ed25519 public key, including its BEGIN and END lines");
		expect(text).toContain('aria-describedby="publicKey-hint publicKey-error"');
		expect(text).toContain('aria-invalid="true"');
		expect(text).not.toContain("nonsense");
		expect(await count("integration_keys")).toBe(0);
	});

	it("says what is wrong with a key at the top, with a link to the box", async () => {
		const { id, keys } = await outside();
		const { text } = await post(keys, { publicKey: "nonsense" });
		expect(text).toMatch(/tabindex="-1" autofocus>\s*<h2[^>]*>There is a problem/);
		expect(text).toContain('<li><a href="#publicKey">Paste the whole Ed25519 public key');
		const again = await call("GET", keys);
		expect(again.res.status).toBe(303);
		expect(again.res.headers.get("Location")).toMatch(new RegExp(`^/admin/apps/${id}[?]`));
	});

	it("explains an over-long key", async () => {
		const { keys } = await outside();
		const { res, text } = await post(keys, { publicKey: "k".repeat(1001) });
		expect(res.status).toBe(422);
		expect(text).toContain("That is too long to be a public key.");
	});

	it("stops at two keys and says the limit is reached", async () => {
		const { id, keys } = await outside();
		for (let i = 0; i < 2; i++) expect((await post(keys, await keyPair())).res.status).toBe(303);
		const page = (await get(`/admin/apps/${id}`)).text;
		expect(page).toContain("two keys, which is the limit");
		expect(page).not.toContain("<textarea");
		const third = await post(keys, await keyPair());
		expect(third.res.status).toBe(409);
		expect(third.text).toContain("An integration can have at most 2 keys");
		expect(await count("integration_keys")).toBe(2);
	});

	it("says a key that is already added is already added", async () => {
		const { keys } = await outside();
		const pair = await keyPair();
		await post(keys, pair);
		const again = await post(keys, pair);
		expect(again.res.status).toBe(409);
		expect(again.text).toContain("This key is already registered on this integration");
	});

	it("refuses a private key everywhere without keeping or repeating it", async () => {
		const logs = [
			vi.spyOn(console, "log"),
			vi.spyOn(console, "error"),
			vi.spyOn(console, "warn"),
			vi.spyOn(console, "info"),
		];
		const { id, keys, integration } = await outside();
		const { privateKey } = await keyPair();
		const body = privateKey.split("\n")[1];
		const { res, text } = await post(keys, { publicKey: privateKey });
		expect(res.status).toBe(422);
		expect(text).toContain(
			"That&#39;s the private key. Make a new pair, because this one has now been shared, then paste the public key."
		);
		expect(text).not.toContain(body);
		expect(text).not.toContain("BEGIN PRIVATE KEY");

		const long = `${privateKey}${"A".repeat(4000)}`;
		const tooLong = await post(keys, { publicKey: long });
		expect(tooLong.text).toContain("private key");
		expect(tooLong.text).not.toContain("too long");

		const api = await call("POST", `/admin/services/${id}/integrations/${integration}/keys`, {
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify({ publicKey: privateKey }),
		});
		expect(api.res.status).toBe(400);
		expect(api.text).toContain(PRIVATE_PREFIX);
		expect(api.text).not.toContain(body);

		expect(await count("integration_keys")).toBe(0);
		const everything = JSON.stringify([
			await rows("SELECT * FROM audit_log"),
			await rows("SELECT * FROM integration_keys"),
			await rows("SELECT * FROM integrations"),
			logs.map((spy) => spy.mock.calls),
		]);
		expect(everything).not.toContain(body);
		expect(everything).not.toContain("PRIVATE KEY");
	});

	it("is a 404 for another org's integration and for a wrong integration id", async () => {
		const { id } = await outside();
		await seedService("theirs", "other");
		await env.DB.prepare(
			"INSERT INTO integrations (id, org_id, service_id, environment, enabled, created_at, updated_at) VALUES ('int-other', 'other', 'theirs', 'production', 1, 1, 1)"
		).run();
		const { publicKey } = await keyPair();
		for (const path of [
			`/admin/apps/theirs/integrations/int-other/keys`,
			`/admin/apps/${id}/integrations/int-other/keys`,
			`/admin/apps/${id}/integrations/nope/keys`,
		]) {
			const { res, text } = await post(path, { publicKey });
			expect(res.status).toBe(404);
			expect(text).toContain("App not found");
		}
		expect(await count("integration_keys")).toBe(0);
	});
});

describe("a database failure", () => {
	const brokenBatch = {
		...env,
		DB: new Proxy(env.DB, {
			get(db, prop) {
				if (prop === "batch") return () => Promise.reject(new Error("boom"));
				const value = Reflect.get(db, prop);
				return typeof value === "function" ? value.bind(db) : value;
			},
		}),
	} as unknown as Env;

	it("is a plain 500 that creates nothing and shows nothing", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { res, text } = await post("/admin/apps", validForm(), { env: brokenBatch });
		expect(res.status).toBe(500);
		expect(text).not.toContain("boom");
		expect(await count("services")).toBe(0);
	});

	it("is a plain 500 when adding a key", async () => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { keys } = await outside();
		const { res } = await post(keys, await keyPair(), { env: brokenBatch });
		expect(res.status).toBe(500);
	});
});

describe("an app's privacy level", () => {
	const level = async (id: string) =>
		(await rows<ServiceRow>("SELECT privacy FROM services WHERE id = ?", id))[0].privacy;

	it("starts at standard and is saved from the app's page", async () => {
		const { path, id } = await connect();
		const before = (await get(path)).text;
		expect(before).toContain('value="standard" checked');
		expect(before).toContain("A change applies to new errors within about a minute.");

		const { res } = await post(`${path}/privacy`, { privacy: "location" });
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe(`${path}?saved=privacy`);
		expect(await level(id)).toBe("location");
		const after = (await get(`${path}?saved=privacy`)).text;
		expect(after).toContain('value="location" checked');
		expect(after).toContain("Privacy level saved");
		const [entry] = await rows<AuditLogRow>(
			"SELECT * FROM audit_log WHERE target = ? AND action = 'service.update'",
			id
		);
		expect(entry.detail_json).toBe('{"privacy":"location","shareMessages":false}');
	});

	it("turns away a level that doesn't exist, another site and a missing app", async () => {
		const { path, id } = await connect();
		expect((await post(`${path}/privacy`, { privacy: "none" })).res.status).toBe(422);
		const cross = await post(
			`${path}/privacy`,
			{ privacy: "masked" },
			{ origin: "https://evil.example" }
		);
		expect(cross.res.status).toBe(403);
		expect((await post("/admin/apps/gone/privacy", { privacy: "masked" })).res.status).toBe(404);
		expect(await level(id)).toBe("standard");
	});
});

describe("a form's address opened with GET, as after signing in again", () => {
	it.each([
		["privacy", ""],
		["projektor", ""],
		["test", ""],
		["members/MEMBER/resend", ""],
		["integrations/INTEGRATION/keys", ""],
		["alerts/some-rule/delete", "/alerts"],
	])("goes from %s to a page that says nothing was changed", async (form, page) => {
		const { id, integration } = await outside();
		const [member] = await rows<{ id: string }>("SELECT id FROM team_members");
		const saved = () => Promise.all(TABLES.map((table) => rows(`SELECT * FROM ${table}`)));
		const before = await saved();
		const sent = (await emails.sent()).length;
		const path = form.replace("MEMBER", member.id).replace("INTEGRATION", integration);
		const { res } = await get(`/admin/apps/${id}/${path}`);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe(`/admin/apps/${id}${page}?notice=signin`);
		const { text } = await get(res.headers.get("Location") as string);
		expect(text).toContain("Nothing was changed.");
		expect(await saved()).toEqual(before);
		expect(await emails.sent()).toHaveLength(sent);
	});

	it("says an unknown app isn't found", async () => {
		const { res } = await get("/admin/apps/gone/test");
		expect((await get(res.headers.get("Location") as string)).res.status).toBe(404);
	});
});

describe("changing an app", () => {
	const settingsOf = (app: { id: string }) => `/admin/apps/${app.id}/settings`;
	const audits = async (action: string) =>
		(await rows<AuditLogRow>("SELECT * FROM audit_log WHERE action = ?", action)).map((row) => ({
			actor: row.actor,
			detail: JSON.parse(row.detail_json ?? "{}"),
		}));
	const change = async (app: { id: string }, extra: Form = {}) => {
		const [service] = await rows<ServiceRow>("SELECT * FROM services WHERE id = ?", app.id);
		const [sender] = await rows<{ client: string | null }>(
			"SELECT client FROM integrations WHERE service_id = ?",
			app.id
		);
		return post(settingsOf(app), {
			name: service.name,
			kind: sender ? (sender.client ?? "") : "hono",
			team: service.team_id,
			teamName: "",
			email: "",
			environments: JSON.parse(service.alert_environments_json).join(", "),
			...extra,
		});
	};
	const senders = () =>
		rows<{ client: string | null; environment: string }>(
			"SELECT client, environment FROM integrations ORDER BY environment"
		);

	it("shows what the app has now, and what a new name does", async () => {
		const app = await connect({ environment: "staging" });
		const { text } = await get(settingsOf(app));
		expect(text).toContain(`value="${app.form.name}"`);
		expect(text).toMatch(/id="kind-hono"[^>]* checked/);
		expect(text).toMatch(/<option value="[^"]+" selected>Team-/);
		expect(text).toMatch(/id="environments"[^>]*value="staging"/);
		expect(text).toContain(escapeHtml("change it in the app's code too and deploy"));
		expect(text).toContain(`href="/admin/apps/${app.id}/alerts"`);
	});

	it("changes the name, team and environments, and records who did it", async () => {
		const app = await connect();
		await seedService("other");
		const { res } = await change(app, {
			name: "renamed",
			team: "team-other",
			environments: "production, staging,, production",
		});
		expect(res.headers.get("Location")).toBe(`/admin/apps/${app.id}?saved=settings`);
		const [row] = await rows<ServiceRow>("SELECT * FROM services WHERE id = ?", app.id);
		expect(row).toMatchObject({
			name: "renamed",
			team_id: "team-other",
			alert_environments_json: '["production","staging"]',
		});
		expect(await audits("service.update")).toEqual([
			{
				actor: "admin@x.test",
				detail: {
					name: "renamed",
					teamId: "team-other",
					alertEnvironments: ["production", "staging"],
				},
			},
		]);
	});

	it("records nothing when nothing changed", async () => {
		const app = await outside();
		const before = await count("audit_log");
		expect((await change(app)).res.status).toBe(303);
		expect(await count("audit_log")).toBe(before);
	});

	it("makes a new team and emails its first person", async () => {
		const app = await connect();
		const { res } = await change(app, {
			team: "new",
			teamName: "Fresh",
			email: "fresh@example.test",
		});
		expect(res.headers.get("Location")).toBe(
			`/admin/apps/${app.id}?saved=settings&email=sent#emailed`
		);
		expect(await rows("SELECT t.name FROM services s JOIN teams t ON t.id = s.team_id")).toEqual([
			{ name: "Fresh" },
		]);
		expect((await emails.sent()).map(({ to }) => to)).toContain("fresh@example.test");
	});

	it("gives a Hono app what a key needs, and shows the first step as not done", async () => {
		const app = await connect();
		await env.DB.prepare("UPDATE services SET last_heard_at = 1").run();
		const { res } = await change(app, { kind: "js" });
		expect(res.headers.get("Location")).toBe(`/admin/apps/${app.id}?saved=kind#kind-changed`);
		expect(await senders()).toEqual([{ client: "js", environment: "production" }]);
		expect(await audits("integration.create")).toHaveLength(1);
		const { text } = await get(`/admin/apps/${app.id}?saved=kind`);
		expect(text).toContain("The app now has different steps to follow.");
		expect(text).toMatch(
			/1\. Add Flarebell to your app<\/h2>\s*<p class="mark"><strong class="now">/
		);
	});

	it("deletes the keys of an app that becomes a Hono Worker", async () => {
		const app = await outside();
		expect((await post(app.keys, { publicKey: (await keyPair()).publicKey })).res.status).toBe(303);
		expect(await count("integration_keys")).toBe(1);
		await change(app, { kind: "hono" });
		expect(await count("integrations")).toBe(0);
		expect(await count("integration_keys")).toBe(0);
		expect(await audits("integration.delete")).toMatchObject([{ actor: "admin@x.test" }]);
	});

	it("keeps the keys when only the language changes", async () => {
		const app = await outside();
		await post(app.keys, { publicKey: (await keyPair()).publicKey });
		await change(app, { kind: "other" });
		expect(await senders()).toEqual([{ client: "other", environment: "production" }]);
		expect(await count("integration_keys")).toBe(1);
		expect(await audits("integration.update")).toEqual([
			{ actor: "admin@x.test", detail: { client: "other", environment: "production" } },
		]);
	});

	it("moves the only key with its environment, but not one that never sent alerts", async () => {
		const app = await outside();
		await change(app, { environments: "live" });
		expect(await senders()).toEqual([{ client: "js", environment: "live" }]);
		await env.DB.prepare("UPDATE integrations SET environment = 'preview'").run();
		await change(app, { name: "another-name" });
		expect(await senders()).toEqual([{ client: "js", environment: "preview" }]);
	});

	it("lets an app whose language was never asked be saved without choosing one", async () => {
		const app = await outside();
		await env.DB.prepare("UPDATE integrations SET client = NULL").run();
		expect((await get(settingsOf(app))).text).not.toMatch(/name="kind"[^>]* checked/);
		expect((await change(app, { name: "unasked" })).res.status).toBe(303);
		expect(await senders()).toEqual([{ client: null, environment: "production" }]);
	});

	it("says what is wrong, keeps what was typed and changes nothing", async () => {
		const app = await connect();
		const taken = await connect();
		const [before] = await rows("SELECT * FROM services WHERE id = ?", app.id);
		const cases: [Form, number, string][] = [
			[{ name: "" }, 422, 'href="#name"'],
			[{ kind: "" }, 422, "Choose what kind of app it is"],
			[{ team: "gone" }, 422, "Choose a team from the list"],
			[{ environments: " , " }, 422, "Enter an environment, such as production"],
			[{ environments: "e".repeat(51) }, 422, "Use 50 characters or fewer"],
			[{ name: taken.form.name.toUpperCase() }, 409, `<a href="/admin/apps/${taken.id}">`],
			[{ team: "new", teamName: taken.form.teamName, email: "a@b.test" }, 409, "already exists"],
		];
		for (const [extra, status, message] of cases) {
			const { res, text } = await change(app, { environments: "kept", ...extra });
			expect([extra, res.status]).toEqual([extra, status]);
			expect(text).toContain(message);
			if (!extra.environments) expect(text).toContain('value="kept"');
		}
		expect((await rows("SELECT * FROM services WHERE id = ?", app.id))[0]).toEqual(before);
		expect(await count("teams")).toBe(2);
	});

	it("sets up one key when two people change the kind at once", async () => {
		const app = await connect();
		const results = await Promise.all([change(app, { kind: "js" }), change(app, { kind: "js" })]);
		for (const { res } of results) expect([303, 409]).toContain(res.status);
		expect(await count("integrations")).toBe(1);
	});

	it("finds no app of another organisation", async () => {
		await seedService("theirs", "elsewhere");
		for (const page of ["settings", "remove"]) {
			expect((await get(`/admin/apps/theirs/${page}`)).res.status).toBe(404);
			expect((await post(`/admin/apps/theirs/${page}`, validForm())).res.status).toBe(404);
		}
		expect(await rows("SELECT name FROM services")).toEqual([{ name: "theirs" }]);
	});
});

describe("removing an app", () => {
	it("asks first, naming the app and what goes with it", async () => {
		const app = await connect({ name: "goner" });
		const { text } = await get(`/admin/apps/${app.id}/remove`);
		expect(text).toContain("Remove goner?");
		expect(text).toContain("This deletes its alerts");
		expect(text).toContain("It can't be undone.");
		expect(await count("services")).toBe(1);
	});

	it("changes nothing for a HEAD request, which Hono sends to the GET handler", async () => {
		const app = await connect();
		for (const page of ["settings", "remove"]) {
			expect((await call("HEAD", `/admin/apps/${app.id}/${page}`)).res.status).toBe(200);
		}
		expect(await count("services")).toBe(1);
	});

	it("deletes it, records who did it and keeps the team", async () => {
		const app = await outside();
		const { res } = await post(`/admin/apps/${app.id}/remove`, {});
		expect(res.headers.get("Location")).toBe("/admin/apps?notice=removed");
		expect((await get("/admin/apps?notice=removed")).text).toContain("App removed.");
		expect(await count("services")).toBe(0);
		expect(await count("integrations")).toBe(0);
		expect(await count("teams")).toBe(1);
		expect(
			await rows("SELECT actor, target FROM audit_log WHERE action = 'service.delete'")
		).toEqual([{ actor: "admin@x.test", target: app.id }]);
		expect((await post(`/admin/apps/${app.id}/remove`, {})).res.status).toBe(404);
	});

	it("shows it as removed to both of two people who remove it at once", async () => {
		const app = await connect();
		const path = `/admin/apps/${app.id}/remove`;
		const results = await Promise.all([post(path, {}), post(path, {})]);
		for (const { res } of results) expect([303, 404]).toContain(res.status);
		expect(await count("services")).toBe(0);
	});
});
