import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { AuditLogRow, NotificationRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { emails, notifications } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
const HOSTILE = `<script>alert("x")</script>&'`;

let token: string;
let counter = 0;

const unique = (prefix: string) => `${prefix}-${counter++}`;
const seconds = () => Math.floor(Date.now() / 1000);
const advance = (sec: number) => vi.setSystemTime(Date.now() + sec * 1000);

interface Options {
	form?: Record<string, string>;
	headers?: Record<string, string>;
	signedIn?: boolean;
	origin?: string | null;
	env?: Env;
}

async function call(method: string, path: string, options: Options = {}) {
	const headers: Record<string, string> = { ...options.headers };
	if (options.signedIn !== false) headers["Cf-Access-Jwt-Assertion"] = token;
	let body: string | undefined;
	if (method === "POST") {
		body = new URLSearchParams(options.form ?? {}).toString();
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		if (options.origin !== null) headers.Origin = options.origin ?? ORIGIN;
	}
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
const post = (path: string, options?: Options) => call("POST", path, options);

const rows = async <T>(sql: string, ...args: unknown[]) =>
	(
		await env.DB.prepare(sql)
			.bind(...args)
			.all<T>()
	).results;

interface Seed {
	name?: string;
	org?: string;
	outside?: boolean;
	heard?: number | null;
	members?: [email: string, confirmed: boolean][];
}

async function seedApp({
	name = unique("app"),
	org = "default",
	outside = false,
	heard = null,
	members = [["a@x.test", true]],
}: Seed = {}) {
	const serviceId = crypto.randomUUID();
	const teamId = crypto.randomUUID();
	const memberIds = members.map(() => crypto.randomUUID());
	const statements = [
		env.DB.prepare("INSERT INTO teams VALUES (?, ?, ?, 1, 1)").bind(teamId, org, unique("Team")),
		env.DB.prepare(
			"INSERT INTO services (id, org_id, team_id, name, last_heard_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 1, 1)"
		).bind(serviceId, org, teamId, name, heard),
		...members.map(([email, confirmed], i) =>
			env.DB.prepare(
				"INSERT INTO team_members (id, org_id, team_id, email, verified_at, created_at) VALUES (?, ?, ?, ?, ?, 1)"
			).bind(memberIds[i], org, teamId, email, confirmed ? 1 : null)
		),
	];
	if (outside) {
		const integrationId = crypto.randomUUID();
		statements.push(
			env.DB.prepare(
				"INSERT INTO integrations (id, org_id, service_id, environment, created_at, updated_at) VALUES (?, ?, ?, 'production', 1, 1)"
			).bind(integrationId, org, serviceId)
		);
		if (heard) {
			statements.push(
				env.DB.prepare("INSERT INTO integration_keys VALUES (?, ?, ?, 'pem', 1)").bind(
					crypto.randomUUID(),
					org,
					integrationId
				)
			);
		}
	}
	await env.DB.batch(statements);
	return { serviceId, teamId, memberIds, name, path: `/admin/apps/${serviceId}` };
}

const seedUnregistered = (name: string, seen: number, dropped = 1) =>
	env.DB.prepare("INSERT INTO unregistered_services VALUES ('default', ?, ?, ?)")
		.bind(name, seen, dropped)
		.run();

function emailFailingFor(...addresses: string[]): Env {
	const EMAIL = {
		send: (email: { to: string }) =>
			addresses.includes(email.to)
				? Promise.reject(
						Object.assign(new Error("<b>nope</b>"), { code: "E_RECIPIENT_NOT_ALLOWED" })
					)
				: env.EMAIL.send(email as never),
	} as unknown as SendEmail;
	return { ...env, EMAIL };
}

const TABLES = [
	"audit_log",
	"notifications",
	"incidents",
	"integration_keys",
	"integrations",
	"rules",
	"team_members",
	"services",
	"teams",
	"unregistered_services",
] as const;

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
	vi.useFakeTimers({ toFake: ["Date"] });
	await env.DB.batch(TABLES.map((table) => env.DB.prepare(`DELETE FROM ${table}`)));
	await emails.reset();
	await notifications.reset();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.spyOn(globalThis, "fetch");
});

describe("last heard from", () => {
	it("says so on each app, and says when it is still waiting", async () => {
		const heard = seconds() - 3600;
		await seedApp({ name: "heard-app", heard });
		await seedApp({ name: "quiet-app" });
		const { res, text } = await get("/admin/apps");
		expect(res.status).toBe(200);
		expect(text).toContain(
			`Last heard from <time datetime="${new Date(heard * 1000).toISOString()}">`
		);
		expect(text.match(/Waiting to hear from it/g)).toHaveLength(1);
		expect(text.match(/All times are in UTC\./g)).toHaveLength(1);
	});

	it("tells a Worker that it appears once it reports an error", async () => {
		const { path } = await seedApp();
		const { text } = await get(path);
		expect(text).toContain("A Worker only shows up here once it reports an error");
		expect(text).not.toContain("once it asks for a token");
	});

	it("tells an app outside Cloudflare that it appears once it asks for a token", async () => {
		const { path } = await seedApp({ outside: true });
		const { text } = await get(path);
		expect(text).toContain("done once the app asks Flarebell for a token.");
		expect(text).not.toContain("only shows up here");
	});

	it("shows the time as a fact once the app has been heard from", async () => {
		const heard = seconds() - 120;
		const { path } = await seedApp({ heard });
		const { text } = await get(path);
		expect(text).toContain(
			`Last heard from <time datetime="${new Date(heard * 1000).toISOString()}"`
		);
		expect(text).not.toContain("shows up here");
		expect(text.match(/All times are in UTC\./g)).toHaveLength(1);
	});
});

describe("the checklist on an app's page", () => {
	const words = (text: string) => {
		const steps = text.split('<ol class="check">')[1].split(/<li id="(?:connect|people|check)">/);
		return steps.slice(1).map((step) => /Do this now|Not done yet|<strong>Done/.exec(step)?.[0]);
	};
	const [NOW, LATER, DONE] = ["Do this now", "Not done yet", "<strong>Done"];
	const plain = (text: string) => text.replace(/<[^>]+>/g, "").replaceAll("&#39;", "'");

	const addError = (
		serviceId: string,
		state: string,
		{ environment = "production", org = "default", at = seconds() } = {}
	) => {
		const id = crypto.randomUUID();
		return env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
				first_seen_at, last_seen_at, updated_at) VALUES (?1, ?2, ?3, ?4, ?1, 'E', ?5, ?6, ?6, ?6)`
		)
			.bind(id, org, serviceId, environment, state, at)
			.run()
			.then(() => id);
	};
	const addEmail = (incidentId: string, recipient: string, status: "sent" | "failed") =>
		env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
			VALUES (?1, 'default', ?2, ?1, ?3, 'open', ?4, 1)`
		)
			.bind(crypto.randomUUID(), incidentId, recipient, status)
			.run();
	const setFirst = (serviceId: string, first: string) =>
		env.DB.prepare("UPDATE services SET first_alert = ? WHERE id = ?").bind(first, serviceId).run();

	it("starts with the first step, and counts what is left", async () => {
		const { path, name } = await seedApp({ members: [["w@x.test", false]] });
		const { text } = await get(path);
		expect(words(text)).toEqual([NOW, LATER, LATER]);
		expect(text).toContain(`${name} is added. 3 steps left before it can alert anyone.`);
		expect(text).toContain("/flarebell-test");
		expect(text).toContain("A new app's first error always sends an alert.");
		expect(text).toContain('<details class="settings"><summary>');
		expect(text).not.toContain("See the steps again");
	});

	it("is right when someone confirms before the app is set up", async () => {
		const { path } = await seedApp();
		const { text } = await get(path);
		expect(words(text)).toEqual([NOW, DONE, LATER]);
		expect(text).toContain("2 steps left");
	});

	it("doesn't take signing in for an error", async () => {
		const { path } = await seedApp({ outside: true, heard: seconds() });
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, NOW]);
		expect(text).toContain("1 step left");
		expect(text).toContain("See the steps again");
		expect(text).toContain("Send one event, then check here.");
	});

	it("gives a JavaScript server its own test", async () => {
		const { path } = await seedApp({ outside: true });
		await env.DB.prepare("UPDATE integrations SET client = 'js'").run();
		expect((await get(path)).text).toContain("flarebell.report(new Error(&quot;Flarebell test");
	});

	it("says that nobody was emailed about an error that came before anyone confirmed", async () => {
		const { serviceId, path } = await seedApp({ members: [["w@x.test", false]] });
		const alert = await addError(serviceId, "open");
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, NOW, LATER]);
		expect(text).toContain("Nobody was emailed, because nobody has confirmed yet.");
		expect(text).toContain(`href="/admin/alerts/${alert}"`);
		expect(text).not.toContain("/flarebell-test");

		await env.DB.prepare("UPDATE team_members SET verified_at = 1").run();
		const after = (await get(path)).text;
		expect(words(after)).toEqual([DONE, DONE, DONE]);
		expect(after).not.toContain("Nobody was emailed");
	});

	it("is connected once an error was emailed, and says to whom", async () => {
		const heard = seconds() - 120;
		const { serviceId, path, name } = await seedApp({ heard });
		const alert = await addError(serviceId, "open");
		await addEmail(alert, "a@x.test", "sent");
		await addEmail(alert, "a@x.test", "sent");
		await addEmail(alert, "b@x.test", "sent");
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, DONE]);
		expect(plain(text)).toContain(`${name} is connected. Last heard from 2 minutes ago.`);
		expect(plain(text)).toContain(
			"An error arrived just now, and a@x.test and b@x.test were emailed. See the alert"
		);
		expect(text).toContain(`href="/admin/alerts?service=${serviceId}"`);
		expect(text).toContain('<details class="settings" open>');
	});

	it("isn't done while the only email failed, but one failure doesn't undo what worked", async () => {
		const { serviceId, path } = await seedApp();
		const worked = await addError(serviceId, "resolved", { at: seconds() - 900 });
		await addEmail(await addError(serviceId, "open"), "a@x.test", "failed");
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, NOW]);
		expect(text).toContain("but the email couldn&#39;t be sent. Check your email settings");
		await addEmail(worked, "a@x.test", "sent");
		expect(words((await get(path)).text)).toEqual([DONE, DONE, DONE]);
	});

	it.each([
		[
			"from an environment that doesn't alert",
			"staging",
			"from staging, which doesn't send alerts. production does.",
		],
		["that is set never to alert", "production", "but its alert settings didn't send an alert."],
	])("says why there was no alert for an error %s", async (_, environment, reason) => {
		const { serviceId, path } = await seedApp();
		await addError(serviceId, "observing", { environment });
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, NOW]);
		expect(plain(text)).toContain(reason);
		expect(text).toContain("/flarebell-test");
	});

	it("shows an app from before the checklist as connected, even with no alerts left", async () => {
		const { serviceId, path } = await seedApp({ heard: seconds() });
		await setFirst(serviceId, "before");
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, DONE]);
		expect(text).toContain("connected before Flarebell had this checklist");
		await addError(serviceId, "observing");
		expect(plain((await get(path)).text)).toContain(
			"It hasn't sent an alert. Alerts after 5 of the same error in 5 minutes."
		);
	});

	it("says so when a later error hasn't sent an alert", async () => {
		const { serviceId, path } = await seedApp();
		await setFirst(serviceId, "production:f:1");
		await addError(serviceId, "resolved", { at: seconds() - 3600 });
		await addError(serviceId, "observing", { at: seconds() - 7200 });
		expect((await get(path)).text).not.toContain("Another error");
		await addError(serviceId, "observing", { at: seconds() - 120 });
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, DONE]);
		expect(plain(text)).toContain(
			"Another error arrived 2 minutes ago. It hasn't sent an alert. Alerts after 5 of the same error in 5 minutes."
		);
	});

	it("stays connected after its alerts are deleted", async () => {
		const { serviceId, path } = await seedApp();
		await setFirst(serviceId, "production:f:1");
		const { text } = await get(path);
		expect(words(text)).toEqual([DONE, DONE, DONE]);
		expect(text).toContain("which has since been deleted");
	});

	it("leaves out another org's and another app's errors", async () => {
		const mine = await seedApp();
		const other = await seedApp({ org: "other" });
		await addError(other.serviceId, "open", { org: "other" });
		await addError((await seedApp({ members: [["z@x.test", true]] })).serviceId, "open");
		expect(words((await get(mine.path)).text)).toEqual([NOW, DONE, LATER]);
	});

	it("names five people of a large team, and links to the rest", async () => {
		const members = [true, false].flatMap((confirmed) =>
			Array.from({ length: 8 }, (_, i): [string, boolean] => [`${confirmed}${i}@x.test`, confirmed])
		);
		const { path, teamId } = await seedApp({ members });
		const { text } = await get(path);
		expect(text).toContain("true4@x.test and 3 more get the alerts.");
		expect(text.match(/\/resend"/g)).toHaveLength(5);
		expect(text).toContain("And 3 more who haven't confirmed.");
		expect(text).toContain(`<a href="/admin/team/${teamId}">Change who is on `);
	});

	it("opens the steps again after a key is added", async () => {
		const { path } = await seedApp({ outside: true, heard: seconds() });
		expect((await get(path)).text).toContain("<details><summary>See the steps");
		expect((await get(`${path}?saved=key`)).text).toContain("<details open><summary>See the steps");
	});
});

describe("apps that aren't registered", () => {
	it("lists them newest first, below the apps, with how to add them", async () => {
		await seedApp({ name: "real-app" });
		await seedUnregistered("older", seconds() - 7200, 1);
		await seedUnregistered("newer", seconds() - 60, 1234);
		const { text } = await get("/admin/apps");
		expect(text.indexOf("real-app")).toBeLessThan(text.indexOf("Not connected yet"));
		expect(text).toContain('<h2 id="unregistered">Not connected yet</h2>');
		expect(text).toContain("These names sent errors that Flarebell dropped");
		expect(text.indexOf("newer")).toBeLessThan(text.indexOf("older"));
		expect(text).toContain("1,234 errors dropped");
		expect(text).toContain("1 error dropped");
		expect(text).toContain(
			'<a class="link" href="/admin/apps/new?name=newer">Add this app<span class="sr"> newer</span></a>'
		);
	});

	it("leaves the section out when there are none", async () => {
		await seedApp();
		expect((await get("/admin/apps")).text).not.toContain("Not connected yet");
	});

	it("shows the section when no apps are connected", async () => {
		await seedUnregistered("ghost", seconds());
		const { text } = await get("/admin/apps");
		expect(text).toContain("No apps are connected yet.");
		expect(text).toContain("Not connected yet");
		expect(text).toContain("ghost");
	});

	it("leaves out a name that has been registered since, without cleaning anything up", async () => {
		await seedUnregistered("later", seconds());
		await seedUnregistered("still-missing", seconds());
		expect((await get("/admin/apps")).text).toContain("later");
		await seedApp({ name: "later" });
		const { text } = await get("/admin/apps");
		expect(text).not.toContain("name=later");
		expect(text).toContain("name=still-missing");
		expect(await rows("SELECT * FROM unregistered_services")).toHaveLength(2);
	});

	it("ignores capitals, both in a registered name and between the names it lists", async () => {
		await seedApp({ name: "Demo-Shop" });
		await seedUnregistered("demo-shop", seconds());
		await seedUnregistered("Ghost", seconds() - 60, 2);
		await seedUnregistered("ghost", seconds(), 3);
		const { text } = await get("/admin/apps");
		expect(text).not.toContain("name=demo-shop");
		expect(text.match(/Add this app/g)).toHaveLength(1);
		expect(text).toContain("name=ghost");
		expect(text).toContain("5 errors dropped");
	});

	it("leaves out a name not seen for 7 days", async () => {
		await seedUnregistered("old-news", seconds() - 7 * 24 * 3600 - 1);
		expect((await get("/admin/apps")).text).not.toContain("Not connected yet");
	});

	it("escapes a hostile name in the list, the link and the prefilled form", async () => {
		await seedUnregistered(HOSTILE, seconds());
		const { text } = await get("/admin/apps");
		expect(text).not.toContain("<script>alert");
		expect(text).toContain("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;");
		const href = `/admin/apps/new?name=${encodeURIComponent(HOSTILE)}`;
		expect(text).toContain(`href="${href.replaceAll("'", "&#39;")}"`);

		const form = await get(href);
		expect(form.text).not.toContain("<script>alert");
		expect(form.text).toContain(
			'value="&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;"'
		);
	});

	it("copes with a name of 100 characters and no spaces", async () => {
		const name = "n".repeat(100);
		await seedUnregistered(name, seconds());
		const { res, text } = await get("/admin/apps");
		expect(res.status).toBe(200);
		expect(text).toContain(`name=${name}`);
	});

	it("fills in only the name box on the form, trimmed and at most 100 characters", async () => {
		const { text } = await get(`/admin/apps/new?name=${encodeURIComponent("  my-api  ")}`);
		expect(text).toContain('name="name" value="my-api"');
		expect(text).toContain('name="environment" value="production"');
		const long = await get(`/admin/apps/new?name=${"z".repeat(150)}`);
		expect(long.text).toContain(`value="${"z".repeat(100)}"`);
		expect(long.text).not.toContain("z".repeat(101));
		expect((await get("/admin/apps/new")).text).toContain('name="name" value=""');
	});
});

describe("an app that alerts nobody", () => {
	const NOBODY = "Nobody gets alerts";

	it("says so on the list, only on the apps it applies to", async () => {
		await seedApp({ name: "quiet", members: [["w@x.test", false]] });
		await seedApp({ name: "empty", members: [] });
		await seedApp({ name: "heard", members: [["a@x.test", true]] });
		const { text } = await get("/admin/apps");
		const rows = text.split("<li>").slice(1);
		const row = (name: string) => rows.find((r) => r.includes(`>${name}</span>`));
		expect(row("quiet")).toContain(NOBODY);
		expect(row("empty")).toContain(NOBODY);
		expect(row("heard")).not.toContain(NOBODY);
	});

	it.each<[string, Seed["members"], string]>([
		["is unconfirmed", [["w@x.test", false]], "open the link in their confirmation email"],
		["is on the team", [], "Add someone to "],
	])("says what to do near the top of the page when nobody %s", async (_, members, advice) => {
		const { path } = await seedApp({ members });
		const { text } = await get(path);
		const top = text.slice(0, text.indexOf("Who gets alerts"));
		expect(top).toContain(NOBODY);
		expect(top).toContain(advice);
	});

	it("says nothing once someone has confirmed", async () => {
		const { path } = await seedApp();
		expect((await get(path)).text).not.toContain(NOBODY);
	});
});

describe("an app whose alerts are switched off", () => {
	const addRule = (
		serviceId: string,
		enabled: 0 | 1,
		route: string | null = null,
		kind: string | null = null
	) =>
		env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, route_pattern, params_json, enabled, created_at, updated_at, error_kind)
			VALUES (?, 'default', ?, ?, '{"count":3,"windowMin":2}', ?, 1, 1, ?)`
		)
			.bind(crypto.randomUUID(), serviceId, route, enabled, kind)
			.run();
	const OFF = "Alerts are switched off";

	it("says it never sends alerts, on its page and the list", async () => {
		const { serviceId, path } = await seedApp();
		await addRule(serviceId, 0);
		await addRule(serviceId, 0, "/api/*");
		const page = (await get(path)).text;
		expect(page).toContain("<dd>Never alerts.");
		expect(page).toContain("And 1 group for some errors.");
		expect(page).not.toContain("of the same error");
		expect((await get("/admin/apps")).text).toContain(OFF);
	});

	it("isn't listed as switched off when a route still has a rule on", async () => {
		const { serviceId, path } = await seedApp();
		await addRule(serviceId, 0);
		await addRule(serviceId, 1, "/api/*");
		expect((await get(path)).text).toContain("<dd>Never alerts.");
		expect((await get("/admin/apps")).text).not.toContain(OFF);
	});

	it.each([
		["switched off", 0, "Never alerts.", "Alerts after 3"],
		["on", 1, "Alerts after 5 of the same error", "Alerts after 3"],
	])(
		"doesn't take a rule for one kind, with the app's rule %s, for the app's own",
		async (_, enabled, said, unsaid) => {
			const { serviceId, path } = await seedApp();
			if (!enabled) await addRule(serviceId, 0);
			await addRule(serviceId, 1, null, "job");
			const { text } = await get(path);
			expect(text).toContain(`<dd>${said}`);
			expect(text).not.toContain(`<dd>${unsaid}`);
		}
	);

	it("shows the default for an app with no rule", async () => {
		const { path } = await seedApp();
		expect((await get(path)).text).toContain("Alerts after 5 of the same error in 5 minutes.");
		expect((await get("/admin/apps")).text).not.toContain(OFF);
	});
});

describe("sending a test alert", () => {
	it("emails each confirmed member, and only them, and logs it", async () => {
		const { serviceId, path } = await seedApp({
			name: "my-api",
			members: [
				["a@x.test", true],
				["b@x.test", true],
				["waiting@x.test", false],
			],
		});
		const { res } = await post(`${path}/test`);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe(`${path}#test`);

		const sent = await emails.sent();
		expect(sent.map((e) => e.to)).toEqual(["a@x.test", "b@x.test"]);
		expect(sent[0].subject).toBe("Test alert for my-api");
		expect(sent[0].text).toContain("This is a test from Flarebell. Nothing is wrong with my-api.");
		expect(sent[0].text).toContain("Real alerts will come from this address.");
		expect(sent[0].text).toContain(`${ORIGIN}/admin/apps/${serviceId}`);
		expect(sent[0].html).toContain(`href="${ORIGIN}/admin/apps/${serviceId}"`);
		expect(sent[0].from.email).toBe("alerts@flarebell.test");

		const log = await rows<NotificationRow>("SELECT * FROM notifications ORDER BY recipient");
		expect(log.map((n) => [n.recipient, n.status, n.transition, n.incident_id])).toEqual([
			["a@x.test", "sent", "test", null],
			["b@x.test", "sent", "test", null],
		]);
		expect(log[0].message_id).toBe(`test:${serviceId}:${seconds()}`);
		const audit = await rows<AuditLogRow>("SELECT * FROM audit_log");
		expect(audit.map((a) => [a.action, a.target, a.actor])).toEqual([
			["service.test", serviceId, "admin@x.test"],
		]);
	});

	it("creates no incident and queues nothing", async () => {
		const { path } = await seedApp();
		await post(`${path}/test`);
		expect(await rows("SELECT * FROM incidents")).toEqual([]);
		expect(await notifications.sent()).toEqual([]);
	});

	it("escapes the app's name in the email", async () => {
		const { path } = await seedApp({ name: HOSTILE });
		await post(`${path}/test`);
		const [email] = await emails.sent();
		expect(email.html).not.toContain("<script>alert");
		expect(email.html).toContain("&#60;script&#62;alert(&#34;x&#34;)");
		expect(email.text).toContain(`Nothing is wrong with ${HOSTILE}.`);
	});

	it("carries on past a failing address and records each result", async () => {
		const { path } = await seedApp({
			members: [
				["a@x.test", true],
				["b@x.test", true],
				["c@x.test", true],
			],
		});
		const { res } = await post(`${path}/test`, { env: emailFailingFor("b@x.test") });
		expect(res.status).toBe(303);
		expect((await emails.sent()).map((e) => e.to)).toEqual(["a@x.test", "c@x.test"]);
		const log = await rows<NotificationRow>("SELECT * FROM notifications ORDER BY recipient");
		expect(log.map((n) => [n.recipient, n.status])).toEqual([
			["a@x.test", "sent"],
			["b@x.test", "failed"],
			["c@x.test", "sent"],
		]);
		expect(log[1].error).toBe("E_RECIPIENT_NOT_ALLOWED: <b>nope</b>");

		const { text } = await get(path);
		expect(text).toContain("<li>a@x.test: Sent</li>");
		expect(text).toContain(
			"<li>b@x.test: Failed: E_RECIPIENT_NOT_ALLOWED: &lt;b&gt;nope&lt;/b&gt;</li>"
		);
		expect(text).toContain("<li>c@x.test: Sent</li>");
		const [audit] = await rows<AuditLogRow>("SELECT * FROM audit_log");
		expect(JSON.parse(audit.detail_json)).toEqual({ sent: 2, failed: 1 });
	});

	it("shows the latest test on the setup page, and only the latest", async () => {
		const { path } = await seedApp({
			members: [
				["a@x.test", true],
				["b@x.test", true],
			],
		});
		const before = (await get(path)).text;
		expect(before).not.toContain("Latest test");
		expect(before).toContain("Send a test email");
		expect(before).toContain(
			"Sends a test email to everyone confirmed on the team. It doesn't check that the app can report errors."
		);

		await post(`${path}/test`, { env: emailFailingFor("a@x.test") });
		advance(60);
		const sentAt = seconds();
		await post(`${path}/test`);
		const { text } = await get(path);
		expect(text).toContain("Latest test");
		expect(text).toContain(`Tested <time datetime="${new Date(sentAt * 1000).toISOString()}">`);
		expect(text).toContain("<li>a@x.test: Sent</li>");
		expect(text).not.toContain("Failed");
		expect(text).toContain("Sent means the mail server accepted the email.");
		expect(text).toContain("quarantine");
		expect(await rows("SELECT * FROM notifications")).toHaveLength(4);
	});

	it("refuses a second test within 60 seconds and sends nothing", async () => {
		const { path } = await seedApp();
		expect((await post(`${path}/test`)).res.status).toBe(303);
		advance(59);
		const { res, text } = await post(`${path}/test`);
		expect(res.status).toBe(429);
		expect(text).toContain('<a href="#test">A test was sent less than a minute ago.');
		expect(await emails.sent()).toHaveLength(1);
		expect(await rows("SELECT * FROM notifications")).toHaveLength(1);

		advance(1);
		expect((await post(`${path}/test`)).res.status).toBe(303);
		expect(await emails.sent()).toHaveLength(2);
	});

	it("counts the 60 seconds per app", async () => {
		const first = await seedApp();
		const second = await seedApp({ members: [["z@x.test", true]] });
		await post(`${first.path}/test`);
		expect((await post(`${second.path}/test`)).res.status).toBe(303);
	});

	it("refuses when no one has confirmed, and shows a sentence instead of the button", async () => {
		const { path } = await seedApp({ members: [["waiting@x.test", false]] });
		const page = (await get(path)).text;
		expect(page).not.toContain(`action="${path}/test"`);

		const { res, text } = await post(`${path}/test`);
		expect(res.status).toBe(409);
		expect(text).toContain(
			'<a href="#people">No one on the team has confirmed yet, so there is no one to send a test to.</a>'
		);
		expect(await emails.sent()).toEqual([]);
		expect(await rows("SELECT * FROM notifications")).toEqual([]);
	});

	it("gives a 404 for an app that doesn't exist or belongs to another org", async () => {
		const other = await seedApp({ org: "other" });
		expect((await post(`${other.path}/test`)).res.status).toBe(404);
		expect((await get(other.path)).res.status).toBe(404);
		expect((await post("/admin/apps/nope/test")).res.status).toBe(404);
		expect(await emails.sent()).toEqual([]);
	});

	it("refuses posts that are signed out, cross-site or have no origin", async () => {
		const { path } = await seedApp();
		expect((await post(`${path}/test`, { signedIn: false })).res.status).toBe(401);
		expect((await post(`${path}/test`, { origin: "https://evil.example" })).res.status).toBe(403);
		expect((await post(`${path}/test`, { origin: null })).res.status).toBe(403);
		expect(await emails.sent()).toEqual([]);
	});
});

describe("sending a new confirmation link", () => {
	const hashOf = async (memberId: string) =>
		(
			await env.DB.prepare("SELECT verify_token_hash AS h FROM team_members WHERE id = ?")
				.bind(memberId)
				.first<{ h: string | null }>()
		)?.h;

	it("shows a button for each member who hasn't confirmed, and only them", async () => {
		const { path, memberIds } = await seedApp({
			members: [
				["a@x.test", true],
				["b@x.test", false],
				["c@x.test", false],
			],
		});
		const { text } = await get(path);
		expect(text.match(/\/resend"/g)).toHaveLength(2);
		expect(text).toContain(`action="${path}/members/${memberIds[1]}/resend"`);
		expect(text).toContain('>Send a new link<span class="sr"> to b@x.test</span></button>');
		expect(text).not.toContain(memberIds[0]);
	});

	it("sends a new link, replaces the old one and says so", async () => {
		const { path, memberIds } = await seedApp({ members: [["b@x.test", false]] });
		await env.DB.prepare("UPDATE team_members SET verify_token_hash = 'old' WHERE id = ?")
			.bind(memberIds[0])
			.run();
		const { res } = await post(`${path}/members/${memberIds[0]}/resend`);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe(`${path}?email=sent#emailed`);
		const [sent] = await emails.sent();
		expect(sent.to).toBe("b@x.test");
		expect(sent.text).toMatch(/Confirm my address: https:\/\/flarebell\.test\/verify\//);
		expect(await hashOf(memberIds[0])).not.toBe("old");
		const [audit] = await rows<AuditLogRow>("SELECT * FROM audit_log");
		expect(audit.action).toBe("member.update");

		const { text } = await get(`${path}?email=sent`);
		expect(text).toContain("Confirmation email sent");
		expect(text).toContain("check Junk");
		expect(text).not.toContain("Confirmation email not sent");
	});

	it.each([
		["E_RECIPIENT_PLAN_RESTRICTED", "restricted", "only delivers to addresses verified"],
		["E_OTHER", "failed", "Check your email settings"],
	])("says why when the email fails (%s)", async (code, query, reason) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { path, memberIds } = await seedApp({ members: [["b@x.test", false]] });
		const failing = {
			...env,
			EMAIL: { send: () => Promise.reject(Object.assign(new Error("secret"), { code })) },
		} as unknown as Env;
		const { res } = await post(`${path}/members/${memberIds[0]}/resend`, { env: failing });
		expect(res.headers.get("Location")).toBe(`${path}?email=${query}#emailed`);
		const { text } = await get(`${path}?email=${query}`);
		expect(text).toContain("Confirmation email not sent");
		expect(text).toContain(reason);
		expect(text).toContain("press Send a new link");
		expect(text).not.toContain("admin API");
		expect(text).not.toContain("secret");
	});

	it("sends one link a minute, and says when to try again", async () => {
		const { path, memberIds } = await seedApp({ members: [["b@x.test", false]] });
		const press = async () =>
			(await post(`${path}/members/${memberIds[0]}/resend`)).res.headers.get("Location");
		expect(await press()).toBe(`${path}?email=sent#emailed`);
		const hash = await hashOf(memberIds[0]);
		expect(await press()).toBe(`${path}?email=soon#emailed`);
		expect(await hashOf(memberIds[0])).toBe(hash);
		expect(await emails.sent()).toHaveLength(1);
		const { text } = await get(`${path}?email=soon`);
		expect(text).toContain("and it still works");
		expect(text).toContain("wait a minute, then press Send a new link");
	});

	it("sends nothing for a member who has already confirmed", async () => {
		const { path, memberIds } = await seedApp({ members: [["a@x.test", true]] });
		const before = await hashOf(memberIds[0]);
		const { res } = await post(`${path}/members/${memberIds[0]}/resend`);
		expect(res.status).toBe(303);
		expect(res.headers.get("Location")).toBe(path);
		expect(await emails.sent()).toEqual([]);
		expect(await hashOf(memberIds[0])).toBe(before);
	});

	it("gives a 404 for a member of another team", async () => {
		const mine = await seedApp({ members: [["a@x.test", true]] });
		const theirs = await seedApp({ members: [["b@x.test", false]] });
		const { res } = await post(`${mine.path}/members/${theirs.memberIds[0]}/resend`);
		expect(res.status).toBe(404);
		expect(await emails.sent()).toEqual([]);
		expect(await hashOf(theirs.memberIds[0])).toBeNull();
	});

	it("gives a 404 for another org's app and member", async () => {
		const other = await seedApp({ org: "other", members: [["b@x.test", false]] });
		const mine = await seedApp();
		expect((await post(`${other.path}/members/${other.memberIds[0]}/resend`)).res.status).toBe(404);
		expect((await post(`${mine.path}/members/${other.memberIds[0]}/resend`)).res.status).toBe(404);
		expect((await post(`${mine.path}/members/nope/resend`)).res.status).toBe(404);
		expect(await emails.sent()).toEqual([]);
		expect(await hashOf(other.memberIds[0])).toBeNull();
	});

	it("refuses posts that are signed out, cross-site or have no origin", async () => {
		const { path, memberIds } = await seedApp({ members: [["b@x.test", false]] });
		const url = `${path}/members/${memberIds[0]}/resend`;
		expect((await post(url, { signedIn: false })).res.status).toBe(401);
		expect((await post(url, { origin: "https://evil.example" })).res.status).toBe(403);
		expect((await post(url, { origin: null })).res.status).toBe(403);
		expect(await emails.sent()).toEqual([]);
		expect(await hashOf(memberIds[0])).toBeNull();
	});
});
