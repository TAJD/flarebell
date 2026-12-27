// Making and revoking keys on the page, and what the API does with one.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOperations, runOperation } from "../src/admin/operations";
import type { Env } from "../src/env";
import { incidentName } from "../src/incident-types";
import worker from "../src/index";
import { DEFAULT_RULE } from "../src/rules-cache";
import { keyActor, type ServiceCtx } from "../src/services/context";
import { runDue, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";

let token: string;

interface Options {
	form?: [string, string][];
	headers?: Record<string, string>;
	env?: Env;
}

async function call(method: string, path: string, options: Options = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method,
			headers: options.headers,
			body: options.form && new URLSearchParams(options.form),
			redirect: "manual",
		}),
		options.env ?? env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { res, text: await res.text() };
}

const page = (path: string) => call("GET", path, { headers: { "Cf-Access-Jwt-Assertion": token } });
const submit = (path: string, form: [string, string][]) =>
	call("POST", path, {
		form,
		headers: { "Cf-Access-Jwt-Assertion": token, Origin: ORIGIN },
	});

// No route is at this path, so a key that is taken is answered 404 and one that isn't 401.
const probe = (key: string | undefined, options: Options = {}) =>
	call("GET", "/api/v1/probe", {
		...options,
		headers: key === undefined ? options.headers : { Authorization: `Bearer ${key}` },
	});

const form = (name: string, apps = ["app-a"], actions = ["ack", "note"]): [string, string][] => [
	["name", name],
	...apps.map((app): [string, string] => ["apps", app]),
	...actions.map((action): [string, string] => ["actions", action]),
];

async function makeKey(name: string, apps?: string[], actions?: string[]): Promise<string> {
	const { res, text } = await submit("/admin/keys/new", form(name, apps, actions));
	expect(res.status).toBe(200);
	return /<pre>(fbk_[\w-]{43})<\/pre>/.exec(text)?.[1] as string;
}

const rows = async <T>(sql: string) => (await env.DB.prepare(sql).all<T>()).results;
const idOf = async (name: string) =>
	(
		await env.DB.prepare("SELECT id FROM api_keys WHERE name = ?")
			.bind(name)
			.first<{ id: string }>()
	)?.id as string;

let logged: string[];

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
	await seedService("app-a");
	await seedService("app-b");
	await seedService("elsewhere", "other");
});

beforeEach(async () => {
	await env.DB.batch([
		env.DB.prepare("DELETE FROM api_keys"),
		env.DB.prepare("DELETE FROM audit_log"),
	]);
	logged = [];
	for (const method of ["log", "warn", "error", "info", "debug"] as const) {
		vi.spyOn(console, method).mockImplementation((...args) => {
			logged.push(JSON.stringify(args));
		});
	}
});

afterEach(() => vi.useRealTimers());

describe("the keys page", () => {
	it("starts with Acknowledge and Add notes ticked, and Resolve and Mute not", async () => {
		const { text } = await page("/admin/keys/new");
		for (const [action, ticked] of [
			["ack", true],
			["note", true],
			["resolve", false],
			["mute", false],
		] as const) {
			expect(text.includes(`value="${action}" checked`), action).toBe(ticked);
		}
	});

	it("shows a key once, and keeps only its hash", async () => {
		const key = await makeKey("Claude Code");

		expect((await probe(key)).res.status).toBe(404);
		const listed = await page("/admin/keys");
		expect(listed.text).toContain("Claude Code");
		expect(listed.text).toContain("See alerts, Acknowledge, Add notes");
		const stored = JSON.stringify([
			await rows("SELECT * FROM api_keys"),
			await rows("SELECT * FROM audit_log"),
		]);
		for (const text of [listed.text, stored, logged.join()]) {
			expect(text).not.toContain(key.slice(4));
		}
		const [{ key_hash }] = await rows<{ key_hash: string }>("SELECT key_hash FROM api_keys");
		expect(key_hash).toMatch(/^[0-9a-f]{64}$/);
	});

	it("records who made a key and who revoked it, with its apps and actions", async () => {
		await makeKey("Claude Code", ["app-a"], ["resolve"]);
		await submit(`/admin/keys/${await idOf("Claude Code")}/revoke`, []);

		const detail = {
			name: "Claude Code",
			apps: ["app-a"],
			actions: ["alert.list", "alert.read", "alert.resolve", "alert.undo_resolve"],
		};
		const audited = await rows<{ actor: string; action: string; detail: string }>(
			"SELECT actor, action, detail_json AS detail FROM audit_log ORDER BY rowid"
		);
		expect(audited.map((row) => [row.actor, row.action, JSON.parse(row.detail)])).toEqual([
			["admin@x.test", "api_key.create", detail],
			["admin@x.test", "api_key.revoke", detail],
		]);
	});

	it.each([
		["no name", form(" "), "Give the key a name."],
		["a control character", form("a\nb"), "control characters"],
		["no app", form("x", []), "Choose at least one app."],
		["another team's app", form("x", ["elsewhere"]), "Choose apps from the list."],
		["an action there isn't", form("x", ["app-a"], ["rules"]), "Invalid"],
	])("makes no key with %s", async (_, fields, said) => {
		const { res, text } = await submit("/admin/keys/new", fields);

		expect(res.status).toBe(422);
		if (said !== "Invalid") expect(text).toContain(said);
		expect(await rows("SELECT id FROM api_keys")).toEqual([]);
	});

	it("never uses a name again, even after the key is revoked", async () => {
		await makeKey("Claude Code");
		await submit(`/admin/keys/${await idOf("Claude Code")}/revoke`, []);

		const again = await submit("/admin/keys/new", form("Claude Code"));

		expect(again.res.status).toBe(409);
		expect(again.text).toContain("aren&#39;t reused");
		expect((await page("/admin/keys")).text).toContain("<h2>Revoked</h2>");
	});

	it("keeps at most 20 live keys", async () => {
		for (let i = 0; i < 20; i++) await makeKey(`key ${i}`);

		const refused = await submit("/admin/keys/new", form("one more"));
		expect(refused.res.status).toBe(409);

		await submit(`/admin/keys/${await idOf("key 0")}/revoke`, []);
		await makeKey("one more");
	});

	it("asks for Access, and changes nothing for a form from another site", async () => {
		expect((await call("GET", "/admin/keys")).res.status).toBe(401);
		const foreign = await call("POST", "/admin/keys/new", {
			form: form("x"),
			headers: { "Cf-Access-Jwt-Assertion": token, Origin: "https://evil.test" },
		});
		expect(foreign.res.status).toBe(403);
		expect(await rows("SELECT id FROM api_keys")).toEqual([]);
	});
});

describe("a request to the API", () => {
	const unauthorized = { error: "Unauthorized" };

	it("is refused alike without a good key, and the log says why without it", async () => {
		const live = await makeKey("live");
		const revoked = await makeKey("revoked");
		await submit(`/admin/keys/${await idOf("revoked")}/revoke`, []);
		const unknown = `fbk_${"a".repeat(43)}`;

		for (const [key, reason] of [
			[undefined, "missing"],
			["not-a-key", "malformed"],
			[unknown, "unknown"],
			[revoked, "revoked"],
		] as const) {
			logged = [];
			const { res, text } = await probe(key);
			expect(res.status, reason).toBe(401);
			expect(JSON.parse(text)).toEqual(unauthorized);
			expect(logged.join()).toContain(reason);
			if (key) expect(logged.join()).not.toContain(key);
		}
		expect((await probe(live)).res.status).toBe(404);
	});

	it("is not let in by an Access token or a cookie", async () => {
		const { res } = await probe(undefined, {
			headers: { "Cf-Access-Jwt-Assertion": token, Cookie: `CF_Authorization=${token}` },
		});
		expect(res.status).toBe(401);
	});

	it("opens nothing outside the API", async () => {
		const headers = { Authorization: `Bearer ${await makeKey("k")}` };
		for (const path of ["/admin/keys", "/admin/apps", "/admin/teams"]) {
			expect((await call("GET", path, { headers })).res.status, path).toBe(401);
		}
	});

	it("reads no database for something that isn't shaped like a key", async () => {
		const db = { prepare: vi.fn() } as unknown as Env["DB"];
		const { res } = await probe("fbk_short", { env: { ...env, DB: db } });
		expect(res.status).toBe(401);
		expect(db.prepare).not.toHaveBeenCalled();
	});

	it("is answered in JSON that isn't stored or shared, at a path there isn't too", async () => {
		const { res, text } = await probe(await makeKey("k"));

		expect(JSON.parse(text)).toEqual({ error: "Not found" });
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(res.headers.get("Set-Cookie")).toBeNull();
		expect(res.headers.get("Access-Control-Allow-Origin")).toBeNull();
		expect((await call("GET", "/api")).res.headers.get("Content-Type")).toContain("json");
	});

	it("is limited for each key, and let through when the limiter is missing or fails", async () => {
		const key = await makeKey("k");
		const id = await idOf("k");
		const withLimiter = (limit: RateLimit["limit"]) => ({ ...env, API_LIMIT: { limit } }) as Env;

		const limit = vi.fn(async () => ({ success: false }));
		const limited = await probe(key, { env: withLimiter(limit) });
		expect(limited.res.status).toBe(429);
		expect(limited.res.headers.get("Retry-After")).toBe("60");
		expect(limit).toHaveBeenCalledWith({ key: id });

		const broken = withLimiter(async () => {
			throw new Error("down");
		});
		expect((await probe(key, { env: broken })).res.status).toBe(404);
		expect((await probe(key, { env: { ...env, API_LIMIT: undefined } })).res.status).toBe(404);
		expect(logged.join()).not.toContain(key);
	});

	it("saves when a key was last used at most once an hour", async () => {
		const key = await makeKey("k");
		const lastUsed = async () =>
			(await rows<{ last_used_at: number }>("SELECT last_used_at FROM api_keys"))[0].last_used_at;
		const start = Date.now();
		vi.useFakeTimers({ toFake: ["Date"], now: start });

		await probe(key);
		const first = await lastUsed();
		expect(first).toBe(Math.floor(start / 1000));
		vi.setSystemTime(start + 3_599_000);
		await probe(key);
		expect(await lastUsed()).toBe(first);
		vi.setSystemTime(start + 3_600_000);
		await probe(key);
		expect(await lastUsed()).toBe(first + 3600);
	});
});

describe("what a key did", () => {
	it("is named on the alert's page, in the lists and in the audit log", async () => {
		const stub = env.INCIDENT.getByName(incidentName("default", "app-a", "production", "fp"));
		const { incidentId: alertId } = await stub.record({
			incident: {
				orgId: "default",
				serviceId: "app-a",
				serviceName: "app-a",
				environment: "production",
				fingerprint: "fp",
				title: "TypeError in GET /",
			},
			rule: { ...DEFAULT_RULE, count: 1 },
			muted: false,
			events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
		});
		await runDue(stub);
		const agent: ServiceCtx = {
			env,
			orgId: "default",
			actor: keyActor("Claude <Code>"),
			access: { apps: ["app-a"], actions: ["alert.ack", "alert.note", "alert.resolve"] },
		};
		const shown = "Claude &lt;Code&gt; (key)";

		await runOperation(alertOperations.ack, agent, { alertId });
		await runOperation(alertOperations.note, agent, { alertId, text: "Looking" });
		await runDue(stub);
		const claimed = await page(`/admin/alerts/${alertId}`);
		expect(claimed.text).toContain(`Acknowledged by ${shown}`);
		expect(claimed.text).toContain(`Note by ${shown}`);

		await runOperation(alertOperations.resolve, agent, { alertId });
		await runDue(stub);
		const resolved = await page(`/admin/alerts/${alertId}`);
		const list = await page("/admin/alerts?state=resolved");
		for (const { text } of [resolved, list]) {
			expect(text).toContain(`Resolved by ${shown}`);
			expect(text).not.toContain("key:Claude");
		}
		const actors = await rows<{ actor: string }>("SELECT DISTINCT actor FROM audit_log");
		expect(actors).toEqual([{ actor: "key:Claude <Code>" }]);
	});
});
