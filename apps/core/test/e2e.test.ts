import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exports } from "cloudflare:workers";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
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
			"[flarebell] shop: TypeError in GET /orders/:id",
			"[flarebell] resolved: shop: TypeError in GET /orders/:id",
		]);
		const [alert, resolved] = await emails.sent();
		expect(alert.to).toBe("shop@x.test");
		expect(alert.text).toContain("1 error since");
		expect(alert.text).toContain("TypeError: Order 42 has no customer\n  at ");
		expect(resolved.text).toContain("Resolved: 1 error between");
	});

	it("turns 500 errors into one email with the right count", async () => {
		vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
		const { request, reportsSent } = await setup("burst", 5);
		const responses = await Promise.all(
			Array.from({ length: 500 }, (_, i) => request(`/orders/${i}`))
		);
		expect(responses.every((res) => res.status === 500)).toBe(true);
		await vi.advanceTimersByTimeAsync(10_000);
		await reportsSent();

		const reportedAt = Date.now();
		vi.useRealTimers();
		vi.useFakeTimers({ toFake: ["Date"], now: reportedAt });
		await emailsReach(1);
		await goQuiet("burst");
		await emailsReach(2);

		expect(await subjects()).toEqual([
			"[flarebell] burst: TypeError in GET /orders/:id",
			"[flarebell] resolved: burst: TypeError in GET /orders/:id",
		]);
		const [alert, resolved] = await emails.sent();
		expect(alert.text).toContain("500 errors since");
		expect(resolved.text).toContain("Resolved: 500 errors between");
	});
});
