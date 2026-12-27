import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { fingerprint } from "@flarebell/shared";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { signAccessToken, signingKey } from "../src/ingest/access-token";
import type { ServiceCtx } from "../src/services/context";
import { deleteIntegration, removeKey, updateIntegration } from "../src/services/integrations";
import { deleteService, updateService } from "../src/services/services";
import { errorEvents, seedService } from "./helpers";

const EVENTS_URL = "https://flarebell.test/v1/events";
const MAX_BODY = 256 * 1024;
const REFUSED = { error: "Unauthorized" };

interface Fixture {
	integrationId: string;
	keyId: string;
	service: string;
	environment: string;
}

let signingPem: string;
let nextId = 0;

const seconds = () => Math.floor(Date.now() / 1000);
const adminCtx = (testEnv: Env = env): ServiceCtx => ({
	env: testEnv,
	orgId: "default",
	actor: "test",
	access: "full",
});

const testEnv = (extra: Partial<Env> = {}) =>
	({ ...env, TOKEN_SIGNING_KEY: signingPem, ...extra }) as Env;

const limiter = (success = true) => ({ limit: vi.fn(async () => ({ success })) });
const withLimiter = (fake: ReturnType<typeof limiter>) =>
	testEnv({ INGEST_LIMIT: fake as unknown as RateLimit });

async function createFixture(environment = "production"): Promise<Fixture> {
	const id = nextId++;
	const service = `svc-events-${id}`;
	const fixture = { integrationId: `int-ev-${id}`, keyId: `key-ev-${id}`, service, environment };
	await seedService(service);
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO integrations (id, org_id, service_id, environment, enabled, created_at, updated_at) VALUES (?, 'default', ?, ?, 1, 1, 1)"
		).bind(fixture.integrationId, service, environment),
		env.DB.prepare(
			"INSERT INTO integration_keys (id, org_id, integration_id, public_key, created_at) VALUES (?, 'default', ?, 'pem', 1)"
		).bind(fixture.keyId, fixture.integrationId),
	]);
	return fixture;
}

async function tokenFor(fixture: Fixture, keyId = fixture.keyId): Promise<string> {
	const key = await signingKey(signingPem);
	const subject = {
		integrationId: fixture.integrationId,
		keyId,
		org: "default",
		service: "name-in-token",
		environment: "environment-in-token",
	};
	return (await signAccessToken(key as NonNullable<typeof key>, subject, seconds())).token;
}

const event = (extra: Record<string, unknown> = {}) => ({
	method: "GET",
	status: 500,
	route: "/orders/:id",
	error: { name: "TypeError", message: "boom", stack: "TypeError: boom\n    at f (a.ts:1:1)" },
	...extra,
});

interface SendOptions {
	env?: Env;
	headers?: Record<string, string>;
	body?: BodyInit | null;
	duplex?: boolean;
}

async function send(token: string | undefined, payload: unknown, options: SendOptions = {}) {
	const headers: Record<string, string> = {
		"Content-Type": "application/json",
		...options.headers,
	};
	if (token) headers.Authorization = `Bearer ${token}`;
	const body = options.body !== undefined ? options.body : JSON.stringify(payload);
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(EVENTS_URL, {
			method: "POST",
			headers,
			body,
			...(options.duplex && { duplex: "half" }),
		} as RequestInit),
		options.env ?? testEnv(),
		ctx
	);
	await waitOnExecutionContext(ctx);
	return res;
}

const post = async (fixture: Fixture, events: unknown[], options: SendOptions = {}) =>
	send(await tokenFor(fixture), { events }, options);

const spyOnConsole = () =>
	(["log", "info", "warn", "error", "debug"] as const).map((method) =>
		vi.spyOn(console, method).mockImplementation(() => {})
	);
const logged = (spies: ReturnType<typeof spyOnConsole>) =>
	spies.flatMap((spy) => spy.mock.calls.map((args) => JSON.stringify(args))).join("\n");

const incidentCount = async (service: string) =>
	(
		await env.DB.prepare("SELECT COUNT(*) AS n FROM incidents WHERE service_id = ?")
			.bind(service)
			.first<{ n: number }>()
	)?.n;

const paddedBody = (bytes: number) => {
	const base = JSON.stringify({ events: [event()], pad: "" });
	return JSON.stringify({ events: [event()], pad: "a".repeat(bytes - base.length) });
};

beforeAll(async () => {
	const pair = await generateKeyPair("EdDSA", { extractable: true });
	signingPem = await exportPKCS8(pair.privateKey);
});
beforeEach(() => errorEvents.reset());
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("accepting events", () => {
	it("queues valid events and counts them", async () => {
		const fixture = await createFixture();
		const res = await post(fixture, [event(), event({ status: 502 })]);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
		const sent = await errorEvents.sent();
		expect(sent).toHaveLength(2);
		expect(sent.map((e) => e.status)).toEqual([500, 502]);
	});

	it("records events under the integration's service and environment, whatever the sender claims", async () => {
		const fixture = await createFixture("staging");
		const res = await post(fixture, [
			event({ service: "someone-else", environment: "production" }),
			event(),
			event({ service: 7, environment: null }),
		]);
		expect(await res.json()).toEqual({ accepted: 3, dropped: 0 });
		for (const sent of await errorEvents.sent()) {
			expect(sent).toMatchObject({ service: fixture.service, environment: "staging" });
		}
	});

	it("takes the name and environment from the integration, not from the token", async () => {
		const fixture = await createFixture("staging");
		await post(fixture, [event()]);
		const [sent] = await errorEvents.sent();
		expect(sent).toMatchObject({ service: fixture.service, environment: "staging" });
	});

	it("reduces events to the app's privacy level before queueing them", async () => {
		const fixture = await createFixture();
		await env.DB.prepare("UPDATE services SET privacy = 'location' WHERE name = ?")
			.bind(fixture.service)
			.run();
		await post(fixture, [event(), event({ status: 502 })]);
		const sent = await errorEvents.sent();
		expect(sent.map((e) => e.error?.message)).toEqual(["", ""]);
		expect(sent[0].error?.stack).toBe("    at f (a.ts:1:1)");
	});

	it("drops invalid events, counts them and still sends the valid ones", async () => {
		const fixture = await createFixture();
		const spies = spyOnConsole();
		const res = await post(fixture, [
			event(),
			event({ status: "hunter2-not-a-number" }),
			"just a string",
			event({ method: "" }),
			null,
			[],
			event({ count: 2 }),
		]);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 2, dropped: 5 });
		expect((await errorEvents.sent()).map((e) => e.count)).toEqual([1, 2]);
		const output = logged(spies);
		expect(output).toContain('"path":"status"');
		expect(output).toContain("invalid_type");
		expect(output).not.toContain("hunter2");
		expect(output).not.toContain("just a string");
	});

	it("accepts 202 with nothing accepted when every event is invalid", async () => {
		const fixture = await createFixture();
		const res = await post(fixture, [{}, 1]);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 0, dropped: 2 });
		expect(await errorEvents.sent()).toEqual([]);
	});

	it("scrubs emails and URL queries on the server", async () => {
		const fixture = await createFixture();
		await post(fixture, [
			event({
				path: "/orders/42?token=s3cret",
				route: "/orders/:id?x=1",
				headers: { Authorization: "Bearer x", "X-Trace": "ada@example.com" },
				error: {
					name: "Error",
					message: "no user ada@example.com at https://api.example.com/v1?key=abc123",
				},
			}),
		]);
		const [sent] = await errorEvents.sent();
		expect(sent.path).toBe("/orders/42");
		expect(sent.route).toBe("/orders/:id");
		expect(sent.headers).toEqual({ "X-Trace": "[email]" });
		expect(sent.error?.message).toBe("no user [email] at https://api.example.com/v1");
	});

	it("accepts exactly 100 events and refuses 101", async () => {
		const fixture = await createFixture();
		const fake = limiter();
		const hundred = Array.from({ length: 100 }, () => event());
		const ok = await post(fixture, hundred, { env: withLimiter(fake) });
		expect(await ok.json()).toEqual({ accepted: 100, dropped: 0 });
		expect(await errorEvents.sent()).toHaveLength(100);

		await errorEvents.reset();
		fake.limit.mockClear();
		const tooMany = await post(fixture, [...hundred, event()], { env: withLimiter(fake) });
		expect(tooMany.status).toBe(400);
		expect(await errorEvents.sent()).toEqual([]);
		expect(fake.limit).not.toHaveBeenCalled();
	});

	it.each([
		["not JSON", "{nope"],
		["an empty body", ""],
		["no events key", JSON.stringify({ event: [] })],
		["events that is not a list", JSON.stringify({ events: "x" })],
		["an empty list", JSON.stringify({ events: [] })],
		["a bare list", JSON.stringify([event()])],
		["null", "null"],
	])("gives 400 for %s", async (_name, body) => {
		const fixture = await createFixture();
		const res = await send(await tokenFor(fixture), undefined, { body });
		expect(res.status).toBe(400);
		expect(await errorEvents.sent()).toEqual([]);
	});

	it("gives 400 when there is no body at all", async () => {
		const fixture = await createFixture();
		const res = await send(await tokenFor(fixture), undefined, { body: null });
		expect(res.status).toBe(400);
	});

	it.each([
		["text/plain", { "Content-Type": "text/plain" }],
		["form data", { "Content-Type": "application/x-www-form-urlencoded" }],
		["no content type", { "Content-Type": "" }],
	])("gives 415 for %s", async (_name, headers) => {
		const fixture = await createFixture();
		const res = await post(fixture, [event()], { headers });
		expect(res.status).toBe(415);
		expect(await errorEvents.sent()).toEqual([]);
	});

	it("accepts a content type with a charset", async () => {
		const fixture = await createFixture();
		const res = await post(fixture, [event()], {
			headers: { "Content-Type": "Application/JSON; charset=utf-8" },
		});
		expect(res.status).toBe(202);
	});
});

describe("size limit", () => {
	it("accepts a body of exactly 256 KB", async () => {
		const fixture = await createFixture();
		const body = paddedBody(MAX_BODY);
		expect(new TextEncoder().encode(body).length).toBe(MAX_BODY);
		const res = await send(await tokenFor(fixture), undefined, { body });
		expect(res.status).toBe(202);
	});

	it("refuses a body one byte over 256 KB, with no Content-Length", async () => {
		const fixture = await createFixture();
		const body = paddedBody(MAX_BODY + 1);
		const res = await send(await tokenFor(fixture), undefined, { body });
		expect(res.status).toBe(413);
		expect(await errorEvents.sent()).toEqual([]);
	});

	it("refuses an oversized body that claims to be small", async () => {
		const fixture = await createFixture();
		const res = await send(await tokenFor(fixture), undefined, {
			body: paddedBody(MAX_BODY + 1),
			headers: { "Content-Length": "10" },
		});
		expect(res.status).toBe(413);
	});

	it("stops reading an endless stream once it is over the limit", async () => {
		const fixture = await createFixture();
		const chunk = new Uint8Array(16 * 1024).fill(32);
		let pulled = 0;
		const body = new ReadableStream<Uint8Array>({
			pull(controller) {
				pulled++;
				controller.enqueue(chunk);
			},
		});
		const res = await send(await tokenFor(fixture), undefined, { body, duplex: true });
		expect(res.status).toBe(413);
		expect(pulled).toBeLessThan((MAX_BODY / chunk.length) * 2);
	});
});

describe("token checks", () => {
	it.each<[string, (fixture: Fixture) => Promise<string | undefined>]>([
		["no header", async () => undefined],
		["a garbage token", async () => "fbt_nope"],
		["a token without the prefix", async (f) => (await tokenFor(f)).slice(4)],
		["a token signed by another key", async (f) => forged(f)],
	])("refuses %s with the same 401 as the token route", async (_name, build) => {
		const fixture = await createFixture();
		const fake = limiter();
		const res = await send(await build(fixture), { events: [event()] }, { env: withLimiter(fake) });
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual(REFUSED);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(await errorEvents.sent()).toEqual([]);
		expect(fake.limit).not.toHaveBeenCalled();
	});

	async function forged(fixture: Fixture) {
		const other = await generateKeyPair("EdDSA", { extractable: true });
		const key = await signingKey(await exportPKCS8(other.privateKey));
		const subject = { ...fixture, org: "default", integrationId: fixture.integrationId };
		return (await signAccessToken(key as NonNullable<typeof key>, subject, seconds())).token;
	}

	it("refuses a header that is not a bearer token or is too long", async () => {
		const fixture = await createFixture();
		const token = await tokenFor(fixture);
		for (const authorization of [
			`Basic ${token}`,
			`Bearer ${token} extra`,
			`Bearer ${"a".repeat(5000)}`,
		]) {
			const res = await send(
				undefined,
				{ events: [event()] },
				{ headers: { Authorization: authorization } }
			);
			expect(res.status).toBe(401);
		}
	});

	it("refuses an expired token", async () => {
		const fixture = await createFixture();
		vi.useFakeTimers({ toFake: ["Date"] });
		const token = await tokenFor(fixture);
		expect((await send(token, { events: [event()] })).status).toBe(202);
		vi.setSystemTime(Date.now() + 3600 * 1000);
		expect((await send(token, { events: [event()] })).status).toBe(401);
	});

	it("gives 503, not 401, when the signing key is missing or unusable", async () => {
		const fixture = await createFixture();
		const token = await tokenFor(fixture);
		for (const secret of [undefined, "not a key"]) {
			const spies = spyOnConsole();
			const res = await send(
				token,
				{ events: [event()] },
				{ env: testEnv({ TOKEN_SIGNING_KEY: secret }) }
			);
			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ error: "Service unavailable" });
			expect(logged(spies)).toContain("token_signing_key_unusable");
		}
	});

	it("logs a reason and the integration id, never the token", async () => {
		const fixture = await createFixture();
		const spies = spyOnConsole();
		const token = await tokenFor(fixture, "no-such-key");
		await send(token, { events: [event()] });
		await send("fbt_garbage", { events: [event()] });
		const output = logged(spies);
		expect(output).toContain("key_removed");
		expect(output).toContain("invalid_token");
		expect(output).toContain(fixture.integrationId);
		expect(output).not.toContain(token);
		expect(output).not.toContain(token.slice(4));
		expect(output).not.toContain("fbt_garbage");
	});

	it("refuses a token for another organisation's integration", async () => {
		const fixture = await createFixture();
		const key = await signingKey(signingPem);
		const subject = { ...fixture, org: "other" };
		const { token } = await signAccessToken(key as NonNullable<typeof key>, subject, seconds());
		expect((await send(token, { events: [event()] })).status).toBe(401);
	});
});

describe("current state of the integration", () => {
	const accepted = async (fixture: Fixture, keyId?: string) =>
		(await send(await tokenFor(fixture, keyId), { events: [event()] })).status;

	it("caches the state in KV for 60 seconds", async () => {
		const fixture = await createFixture();
		const put = vi.spyOn(env.KV, "put");
		await accepted(fixture);
		expect(put).toHaveBeenCalledWith(
			`integration:default:${fixture.integrationId}`,
			expect.stringContaining(fixture.service),
			{ expirationTtl: 60 }
		);
		const get = vi.spyOn(env.KV, "get");
		put.mockClear();
		await accepted(fixture);
		expect(get).toHaveBeenCalled();
		expect(put).not.toHaveBeenCalled();
	});

	it("refuses a disabled integration as soon as the change clears the cache", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await updateIntegration(adminCtx(), {
			serviceId: fixture.service,
			integrationId: fixture.integrationId,
			enabled: false,
		});
		expect(await accepted(fixture)).toBe(401);
		await updateIntegration(adminCtx(), {
			serviceId: fixture.service,
			integrationId: fixture.integrationId,
			enabled: true,
		});
		expect(await accepted(fixture)).toBe(202);
	});

	it("refuses a removed key", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await removeKey(adminCtx(), {
			serviceId: fixture.service,
			integrationId: fixture.integrationId,
			keyId: fixture.keyId,
		});
		expect(await accepted(fixture)).toBe(401);
	});

	it("refuses a deleted integration", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await deleteIntegration(adminCtx(), {
			serviceId: fixture.service,
			integrationId: fixture.integrationId,
		});
		expect(await accepted(fixture)).toBe(401);
	});

	it("refuses a deleted service", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await deleteService(adminCtx(), { serviceId: fixture.service });
		expect(await accepted(fixture)).toBe(401);
	});

	it("refuses once a cached state expires, even if nothing cleared it", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await env.DB.prepare("UPDATE integrations SET enabled = 0 WHERE id = ?")
			.bind(fixture.integrationId)
			.run();
		expect(await accepted(fixture)).toBe(202);
		await env.KV.delete(`integration:default:${fixture.integrationId}`);
		expect(await accepted(fixture)).toBe(401);
	});

	it("accepts a key added seconds ago although the cache doesn't list it", async () => {
		const fixture = await createFixture();
		expect(await accepted(fixture)).toBe(202);
		await env.DB.prepare(
			"INSERT INTO integration_keys (id, org_id, integration_id, public_key, created_at) VALUES ('fresh-key', 'default', ?, 'pem-fresh', 2)"
		)
			.bind(fixture.integrationId)
			.run();
		expect(await accepted(fixture, "fresh-key")).toBe(202);
	});

	it("keeps events flowing after the service is renamed, under the new name", async () => {
		const fixture = await createFixture();
		const token = await tokenFor(fixture);
		expect((await send(token, { events: [event()] })).status).toBe(202);
		await updateService(adminCtx(), {
			serviceId: fixture.service,
			name: `${fixture.service}-renamed`,
		});
		expect((await send(token, { events: [event()] })).status).toBe(202);
		expect((await errorEvents.sent()).map((e) => e.service)).toEqual([
			fixture.service,
			`${fixture.service}-renamed`,
		]);
	});

	it("falls back to the database when KV fails", async () => {
		const fixture = await createFixture();
		const broken = testEnv({
			KV: {
				get: () => Promise.reject(new Error("kv down")),
				put: () => Promise.reject(new Error("kv down")),
				delete: () => Promise.reject(new Error("kv down")),
			} as unknown as KVNamespace,
		});
		const spies = spyOnConsole();
		const res = await post(fixture, [event()], { env: broken });
		expect(res.status).toBe(202);
		expect(logged(spies)).toContain("integration cache read failed");
		expect(logged(spies)).toContain("integration cache write failed");
	});
});

describe("rate limit", () => {
	it("limits by organisation and integration, counting every event in the batch", async () => {
		const fixture = await createFixture();
		const fake = limiter();
		await post(fixture, [event(), event(), event({ status: "bad" })], { env: withLimiter(fake) });
		expect(fake.limit).toHaveBeenCalledOnce();
		expect(fake.limit).toHaveBeenCalledWith({
			key: `default:${fixture.integrationId}`,
			delta: 3,
		});
	});

	it("gives 429 with Retry-After and sends nothing when over the limit", async () => {
		const fixture = await createFixture();
		const res = await post(fixture, [event()], { env: withLimiter(limiter(false)) });
		expect(res.status).toBe(429);
		expect(res.headers.get("Retry-After")).toBe("60");
		expect(await errorEvents.sent()).toEqual([]);
	});

	it("lets events through when the limiter throws", async () => {
		const fixture = await createFixture();
		const spies = spyOnConsole();
		const broken = {
			limit: () => Promise.reject(new Error("limiter down")),
		} as unknown as RateLimit;
		const res = await post(fixture, [event()], { env: testEnv({ INGEST_LIMIT: broken }) });
		expect(res.status).toBe(202);
		expect(logged(spies)).toContain("ingest rate limiter failed");
	});

	it("allows 1000 events a minute with the configured binding, then refuses", async () => {
		const fixture = await createFixture();
		const hundred = Array.from({ length: 100 }, () => event());
		const statuses: number[] = [];
		for (let i = 0; i < 11; i++) statuses.push((await post(fixture, hundred)).status);
		expect(statuses).toEqual([...Array(10).fill(202), 429]);
	});
});

describe("delivery", () => {
	const failingIncidents = (fails: (name: string) => boolean) =>
		testEnv({
			INCIDENT: {
				getByName: (name: string) =>
					fails(name)
						? { record: () => Promise.reject(new Error("object unavailable")) }
						: env.INCIDENT.getByName(name),
			} as unknown as Env["INCIDENT"],
		});

	it("records directly when the queue refuses the batch", async () => {
		const fixture = await createFixture();
		await errorEvents.fail(true);
		const spies = spyOnConsole();
		const res = await post(fixture, [event(), event({ route: "/other" })]);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 2, dropped: 0 });
		expect(await incidentCount(fixture.service)).toBe(2);
		expect(logged(spies)).toContain("recording directly");
	});

	it("gives 503 when the queue and direct recording both fail", async () => {
		const fixture = await createFixture();
		await errorEvents.fail(true);
		spyOnConsole();
		const res = await post(fixture, [event()], { env: failingIncidents(() => true) });
		expect(res.status).toBe(503);
		expect(await incidentCount(fixture.service)).toBe(0);
	});

	it("gives 202 and counts the rest as dropped when direct recording only partly works", async () => {
		const fixture = await createFixture();
		await errorEvents.fail(true);
		const spies = spyOnConsole();
		const bad = await fingerprint({ ...event(), service: fixture.service, fingerprint: "bad" });
		const res = await post(
			fixture,
			[event({ fingerprint: "good" }), event({ fingerprint: "bad" })],
			{
				env: failingIncidents((name) => name.endsWith(bad)),
			}
		);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 1, dropped: 1 });
		expect(await incidentCount(fixture.service)).toBe(1);
		expect(logged(spies)).toContain("could not be recorded");
	});

	it("does not give 503 for a batch with nothing valid, even when the queue is down", async () => {
		const fixture = await createFixture();
		await errorEvents.fail(true);
		const res = await post(fixture, [{}]);
		expect(res.status).toBe(202);
		expect(await res.json()).toEqual({ accepted: 0, dropped: 1 });
	});
});
