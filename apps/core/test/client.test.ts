import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportPKCS8, generateKeyPair } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlarebell } from "../../../middleware/client";
import type { Env } from "../src/env";
import worker from "../src/index";
import { errorEvents, seedService } from "./helpers";

const URL_BASE = "https://flarebell.test";

const pemOf = (label: string, der: ArrayBuffer) =>
	`-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...new Uint8Array(der)))}\n-----END ${label}-----\n`;

async function connect(service: string, registerKey = true) {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	const exported = async (format: "pkcs8" | "spki", key: CryptoKey) =>
		(await crypto.subtle.exportKey(format, key)) as ArrayBuffer;
	const privateKey = pemOf("PRIVATE KEY", await exported("pkcs8", pair.privateKey));
	const publicKey = pemOf("PUBLIC KEY", await exported("spki", pair.publicKey));
	await seedService(service);
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO integrations (id, org_id, service_id, environment, enabled, created_at, updated_at) VALUES (?, 'default', ?, 'production', 1, 1, 1)"
		).bind(`int-${service}`, service),
		...(registerKey
			? [
					env.DB.prepare(
						"INSERT INTO integration_keys (id, org_id, integration_id, public_key, created_at) VALUES (?, 'default', ?, ?, 1)"
					).bind(`key-${service}`, `int-${service}`, publicKey),
				]
			: []),
	]);
	return {
		url: URL_BASE,
		integrationId: `int-${service}`,
		keyId: `key-${service}`,
		privateKey,
	};
}

const requests: { path: string; authorization: string | null; status: number }[] = [];

beforeEach(async () => {
	requests.length = 0;
	await errorEvents.reset();
	const signing = await generateKeyPair("EdDSA", { extractable: true });
	const testEnv = { ...env, TOKEN_SIGNING_KEY: await exportPKCS8(signing.privateKey) } as Env;
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
		const ctx = createExecutionContext();
		const request = new Request(input, init);
		const res = await worker.fetch(request, testEnv, ctx);
		await waitOnExecutionContext(ctx);
		requests.push({
			path: new URL(request.url).pathname,
			authorization: request.headers.get("Authorization"),
			status: res.status,
		});
		return res;
	});
	vi.spyOn(console, "warn").mockImplementation(() => {});
});

afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

describe("the copy-paste client against the Worker", () => {
	it("signs in, is recorded under the integration's service, and reuses the token", async () => {
		const settings = await connect("svc-client-ok");
		const client = createFlarebell({ ...settings, version: { id: "abc123", tag: "v1.0.0" } });

		client.report(new TypeError("Order 7 has no customer for ada@example.com"), {
			method: "GET",
			route: "/orders/:id",
			path: "/orders/7?token=s3cret",
			fingerprint: "first",
		});
		await client.flush();

		expect(requests.map(({ path, status }) => [path, status])).toEqual([
			["/v1/auth/token", 201],
			["/v1/events", 202],
		]);
		const [recorded] = await errorEvents.sent();
		expect(recorded).toMatchObject({
			service: "svc-client-ok",
			environment: "production",
			method: "GET",
			route: "/orders/:id",
			path: "/orders/7",
			status: 500,
			count: 1,
			version: { id: "abc123", tag: "v1.0.0" },
			error: { name: "TypeError", message: "Order 7 has no customer for [email]" },
		});

		client.report(new RangeError("too big"), {
			method: "JOB",
			route: "Digest",
			fingerprint: "second",
		});
		await client.flush();
		expect(requests.filter(({ path }) => path === "/v1/auth/token")).toHaveLength(1);
		const events = requests.filter(({ path }) => path === "/v1/events");
		expect(events).toHaveLength(2);
		expect(events[1].authorization).toBe(events[0].authorization);
		expect((await errorEvents.sent()).map((event) => event.error?.name)).toEqual([
			"TypeError",
			"RangeError",
		]);
	});

	it("sends a burst of repeats as one event with a count", async () => {
		const settings = await connect("svc-client-repeats");
		const client = createFlarebell(settings);
		for (let i = 0; i < 5; i++) {
			client.report(new Error(`Cannot load item ${i}`), { method: "GET", path: `/items/${i}` });
		}
		await client.flush();
		expect((await errorEvents.sent()).map((event) => event.count)).toEqual([1, 4]);
	});

	it("sends a kind, with no method or status for work that isn't a request", async () => {
		const settings = await connect("svc-client-kinds");
		const client = createFlarebell(settings);
		client.report(new Error("no file"), { errorKind: "job", route: "Backup" });
		client.report(new Error("no user"), { errorKind: "request", method: "GET" });
		await client.flush();
		const [job, request] = await errorEvents.sent();
		expect(job).toMatchObject({ errorKind: "job", route: "Backup" });
		expect(job.method).toBeUndefined();
		expect(job.status).toBeUndefined();
		expect(request).toMatchObject({ errorKind: "request", method: "GET", status: 500 });
	});

	it("records nothing and doesn't throw when the server doesn't know the key", async () => {
		const settings = await connect("svc-client-unknown", false);
		const client = createFlarebell(settings);
		client.report(new Error("boom"), { method: "GET" });
		await client.flush();
		expect(requests.map(({ path, status }) => [path, status])).toEqual([["/v1/auth/token", 401]]);
		expect(await errorEvents.sent()).toEqual([]);
	});
});
