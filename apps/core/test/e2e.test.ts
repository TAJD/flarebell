import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { exportJWK, exportPKCS8, exportSPKI, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { createProducer } from "./fixtures/producer";
import { emails, seedMember, seedService } from "./helpers";

const MINUTE = 60_000;

async function setup(service: string, count: number) {
	await seedService(service);
	await seedMember(`${service}@x.test`, { service });
	await seedMember(`unconfirmed-${service}@x.test`, { service, verified: false });
	await env.DB.prepare(
		`INSERT INTO rules (id, org_id, service_id, params_json, created_at, updated_at)
		VALUES (?, 'default', ?, ?, 1, 1)`
	)
		.bind(`rule-${service}`, service, JSON.stringify({ count, windowMin: 5 }))
		.run();
	const app = createProducer(service);
	const ctx = createExecutionContext();
	return {
		request: (path: string) => app.request(path, {}, { FLAREBELL: exports.ReportEntrypoint }, ctx),
		reportsSent: () => waitOnExecutionContext(ctx),
	};
}

const subjects = async () => (await emails.sent()).map((e) => e.subject);

const emailsReach = (count: number) =>
	vi.waitUntil(async () => (await emails.sent()).length >= count, { timeout: 20_000 });

async function goQuiet(service: string): Promise<void> {
	const row = await env.DB.prepare("SELECT * FROM incidents WHERE service_id = ?")
		.bind(service)
		.first<IncidentRow>();
	vi.setSystemTime(Date.now() + 30 * MINUTE);
	await runDurableObjectAlarm(
		env.INCIDENT.getByName(`default:${service}:production:${row?.fingerprint}`)
	);
}

beforeEach(() => emails.reset());
afterEach(() => {
	vi.useRealTimers();
});

describe("from an app's error to an email", () => {
	it("turns one thrown error into exactly one email, and one more when it's resolved", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const { request, reportsSent } = await setup("shop", 1);

		const res = await request("/orders/42?email=ada@example.com");
		expect(res.status).toBe(500);
		expect(await res.json()).toEqual({ error: "Internal Server Error" });
		await reportsSent();
		await emailsReach(1);
		await goQuiet("shop");
		await emailsReach(2);

		expect(await subjects()).toEqual([
			"New in shop: TypeError in GET /orders/:id",
			"Resolved in shop: TypeError in GET /orders/:id",
		]);
		const [alert, resolved] = await emails.sent();
		expect(alert.to).toBe("shop@x.test");
		expect(alert.text).toContain("1 error since");
		expect(alert.text).toContain("TypeError: Order 42 has no customer\n  at ");
		expect(resolved.text).toMatch(/1 errors? (at|between) .*, none since/);
	});

	it("turns 500 errors into one email with the right count", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const { request, reportsSent } = await setup("burst", 5);
		const responses = await Promise.all(
			Array.from({ length: 500 }, (_, i) => request(`/orders/${i}`))
		);
		expect(responses.every((res) => res.status === 500)).toBe(true);
		// The first error is reported at once and the rest after 10 seconds, which must arrive second.
		// An interval of 0 stops the wait itself moving the fake clock towards that timer.
		await vi.waitUntil(
			() => env.DB.prepare("SELECT 1 FROM incidents WHERE service_id = 'burst'").first(),
			{ interval: 0, timeout: 20_000 }
		);
		await vi.advanceTimersByTimeAsync(10_000);
		await reportsSent();

		const reportedAt = Date.now();
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["Date"], now: reportedAt });
		await emailsReach(1);
		await goQuiet("burst");
		await emailsReach(2);

		expect(await subjects()).toEqual([
			"New in burst: TypeError in GET /orders/:id",
			"Resolved in burst: TypeError in GET /orders/:id",
		]);
		const [alert, resolved] = await emails.sent();
		expect(alert.text).toContain("500 errors since");
		expect(resolved.text).toMatch(/500 errors? (at|between) .*, none since/);
	});
});

describe("from an app outside Cloudflare to an email", () => {
	const ISSUER = "https://team.cloudflareaccess.com";

	async function adminApi(testEnv: Env, jwt: string, method: string, path: string, body?: object) {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`https://flarebell.test/admin${path}`, {
				method,
				headers: { "Cf-Access-Jwt-Assertion": jwt, "Content-Type": "application/json" },
				body: body && JSON.stringify(body),
			}),
			testEnv,
			ctx
		);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBeLessThan(300);
		// biome-ignore lint/suspicious/noExplicitAny: response shapes are what the test checks
		return (res.status === 204 ? null : await res.json()) as any;
	}

	async function publicPost(testEnv: Env, path: string, init: RequestInit) {
		const ctx = createExecutionContext();
		const res = await worker.fetch(
			new Request(`https://flarebell.test${path}`, { method: "POST", ...init }),
			testEnv,
			ctx
		);
		await waitOnExecutionContext(ctx);
		return res;
	}

	it("turns one error posted with a token into exactly one email, and one more when it's resolved", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const signing = await generateKeyPair("EdDSA", { extractable: true });
		const testEnv = {
			...env,
			TOKEN_SIGNING_KEY: await exportPKCS8(signing.privateKey),
		} as Env;

		const access = await generateKeyPair("RS256");
		const jwk = { ...(await exportJWK(access.publicKey)), kid: "k1", alg: "RS256" };
		const realFetch = globalThis.fetch;
		vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) =>
			String(input) === `${ISSUER}/cdn-cgi/access/certs`
				? Response.json({ keys: [jwk] })
				: realFetch(input, init)
		);
		const adminJwt = await new SignJWT({ email: "admin@x.test" })
			.setProtectedHeader({ alg: "RS256", kid: "k1" })
			.setIssuer(ISSUER)
			.setAudience("flarebell-admin")
			.setExpirationTime("1h")
			.sign(access.privateKey);
		const api = (method: string, path: string, body?: object) =>
			adminApi(testEnv, adminJwt, method, path, body);

		const team = await api("POST", "/teams", { name: "elixir-team" });
		await api("POST", `/teams/${team.id}/members`, { email: "oncall@x.test" });
		const confirmation = (await emails.sent())
			.at(-1)
			?.text.match(/Confirm my address: (\S+)/)?.[1] as string;
		const confirmed = await publicPost(testEnv, new URL(confirmation).pathname, {});
		expect(await confirmed.text()).toContain("confirmed");
		await emails.reset();

		const service = await api("POST", "/services", { name: "jobs-app", teamId: team.id });
		await api("POST", `/services/${service.id}/rules`, { count: 1, windowMin: 5 });
		const integration = await api("POST", `/services/${service.id}/integrations`, {
			environment: "production",
		});
		const client = await generateKeyPair("EdDSA");
		const key = await api("POST", `/services/${service.id}/integrations/${integration.id}/keys`, {
			publicKey: await exportSPKI(client.publicKey),
		});

		const iat = Math.floor(Date.now() / 1000);
		const assertion = await new SignJWT({
			iss: integration.id,
			aud: "flarebell",
			iat,
			exp: iat + 300,
			jti: crypto.randomUUID(),
		})
			.setProtectedHeader({ alg: "EdDSA", kid: key.id })
			.sign(client.privateKey);
		const exchanged = await publicPost(testEnv, "/v1/auth/token", {
			headers: { Authorization: `Bearer ${assertion}` },
		});
		expect(exchanged.status).toBe(201);
		const { token } = (await exchanged.json()) as { token: string };

		const posted = await publicPost(testEnv, "/v1/events", {
			headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
			body: JSON.stringify({
				events: [
					{
						method: "JOB",
						route: "MyApp.Workers.SendDigest",
						status: 500,
						fingerprint: "MyApp.Workers.SendDigest:RuntimeError",
						error: {
							name: "RuntimeError",
							message: "** (RuntimeError) mailer refused ada@example.com",
							stack:
								"    (my_app 0.1.0) lib/my_app/workers/send_digest.ex:21: MyApp.Workers.SendDigest.perform/1\n    (oban 2.17.0) lib/oban/queue/executor.ex:131: Oban.Queue.Executor.perform/1",
						},
					},
				],
			}),
		});
		expect(posted.status).toBe(202);
		expect(await posted.json()).toEqual({ accepted: 1, dropped: 0 });

		await emailsReach(1);
		await goQuiet(service.id);
		await emailsReach(2);

		expect(await subjects()).toEqual([
			"New in jobs-app: RuntimeError in JOB MyApp.Workers.SendDigest",
			"Resolved in jobs-app: RuntimeError in JOB MyApp.Workers.SendDigest",
		]);
		const [alert, resolved] = await emails.sent();
		expect(alert.to).toBe("oncall@x.test");
		expect(alert.text).toContain("1 error since");
		expect(alert.text).toContain("mailer refused [email]");
		expect(resolved.text).toMatch(/1 errors? (at|between) .*, none since/);
	});
});
