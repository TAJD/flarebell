import {
	createExecutionContext,
	createMessageBatch,
	env,
	getQueueResult,
	runInDurableObject,
} from "cloudflare:test";
import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { notifications, seedService } from "./helpers";

let nextRoute = 0;
const newRoute = () => `/route-${nextRoute++}/:id`;

const event = (route: string, overrides: Partial<ErrorEventInput> = {}) =>
	ErrorEventSchema.parse({
		service: "svc",
		method: "GET",
		status: 500,
		route,
		error: { name: "TypeError", message: "boom", stack: "TypeError: boom\n    at f (a.ts:1:1)" },
		...overrides,
	});

async function consume(events: unknown[], testEnv: Env = env, queue = "error-events") {
	const messages = events.map((body, i) => ({
		id: `m${i}`,
		timestamp: new Date(),
		attempts: 1,
		body,
	}));
	const batch = createMessageBatch(queue, messages);
	const ctx = createExecutionContext();
	await worker.queue(batch, testEnv);
	const result = await getQueueResult(batch, ctx);
	return {
		acked: [...result.explicitAcks].sort(),
		retried: result.retryMessages.map((m) => m.msgId).sort(),
	};
}

const incident = async (e: ReturnType<typeof event>) =>
	env.DB.prepare("SELECT * FROM incidents WHERE fingerprint = ? AND environment = ?")
		.bind(await fingerprint(e), e.environment)
		.first<IncidentRow>();

const sampleCount = async (e: ReturnType<typeof event>) =>
	(await env.SAMPLES.list({ prefix: `default/svc/${e.environment}/${await fingerprint(e)}/` }))
		.objects.length;

function countingIncidents(failFor?: string): { testEnv: Env; calls: string[] } {
	const calls: string[] = [];
	const INCIDENT = {
		getByName(name: string) {
			calls.push(name);
			if (failFor && name.endsWith(failFor)) {
				return { record: () => Promise.reject(new Error("object unavailable")) };
			}
			return env.INCIDENT.getByName(name);
		},
	} as unknown as Env["INCIDENT"];
	return { testEnv: { ...env, INCIDENT }, calls };
}

beforeAll(() => seedService());
beforeEach(async () => {
	vi.spyOn(Math, "random").mockReturnValue(0.5);
	await notifications.reset();
});
afterEach(() => {
	vi.restoreAllMocks();
});

describe("grouping", () => {
	it("makes one call per service, environment and fingerprint", async () => {
		const [a, b] = [event(newRoute()), event(newRoute())];
		const staging = { ...a, environment: "staging" };
		const { testEnv, calls } = countingIncidents();
		const { acked, retried } = await consume([a, b, a, staging, { ...a, count: 3 }], testEnv);

		expect(calls).toHaveLength(3);
		expect(acked).toEqual(["m0", "m1", "m2", "m3", "m4"]);
		expect(retried).toEqual([]);
		expect(await incident(a)).toMatchObject({
			state: "open",
			count: 5,
			title: `TypeError in GET ${a.route}`,
		});
		expect(await incident(b)).toMatchObject({ state: "observing", count: 1 });
		expect(await incident(staging)).toMatchObject({ state: "observing", count: 1 });
	});

	it("titles a 5xx without an exception by its status", async () => {
		const e = event(newRoute(), { status: 503, method: "POST", error: undefined });
		await consume([e]);
		expect(await incident(e)).toMatchObject({ title: `503 in POST ${e.route}` });
	});

	it("joins events that share a sender fingerprint, whatever their message or route", async () => {
		const sender = `grp-${newRoute()}`;
		const a = event(newRoute(), { fingerprint: sender });
		const b = event(newRoute(), {
			fingerprint: sender,
			error: { name: "TypeError", message: "different", stack: "x" },
		});
		await consume([a, b]);
		expect(await fingerprint(a)).toBe(await fingerprint(b));
		expect(await incident(a)).toMatchObject({ count: 2 });
	});

	it("separates sender fingerprints with identical messages", async () => {
		const route = newRoute();
		const [a, b] = [event(route, { fingerprint: "one" }), event(route, { fingerprint: "two" })];
		await consume([a, b]);
		expect(await incident(a)).toMatchObject({ count: 1 });
		expect(await incident(b)).toMatchObject({ count: 1 });
	});

	it("titles a job by its method and worker", async () => {
		const e = event("MyApp.Worker", {
			method: "JOB",
			fingerprint: "job-1",
			error: { name: "RuntimeError", message: "boom" },
		});
		await consume([e]);
		expect(await incident(e)).toMatchObject({ title: "RuntimeError in JOB MyApp.Worker" });
	});

	it("keeps the sender's value out of object names and storage keys", async () => {
		const secret = "sender-secret-value";
		const e = event(newRoute(), { fingerprint: secret });
		const { testEnv, calls } = countingIncidents();
		await consume([e], testEnv);
		expect(calls.join()).not.toContain(secret);
		const keys = (await env.SAMPLES.list({ prefix: "default/svc/" })).objects.map((o) => o.key);
		expect(keys.length).toBeGreaterThan(0);
		expect(keys.join()).not.toContain(secret);
	});

	it("records a non-production environment without alerting", async () => {
		const e = event(newRoute(), { environment: "staging", count: 50 });
		await consume([e]);
		expect(await incident(e)).toMatchObject({ state: "open", count: 50 });
		expect(await notifications.sent()).toEqual([]);
	});
});

describe("retries", () => {
	it("retries only the group that failed", async () => {
		const [good, bad] = [event(newRoute()), event(newRoute())];
		const { testEnv } = countingIncidents(await fingerprint(bad));
		const { acked, retried } = await consume([good, bad, good, bad], testEnv);
		expect(acked).toEqual(["m0", "m2"]);
		expect(retried).toEqual(["m1", "m3"]);
		expect(await incident(good)).toMatchObject({ count: 2 });
	});

	it("retries everything when the service can't be loaded", async () => {
		const broken = {
			prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error()) }) }),
		};
		const testEnv = { ...env, DB: broken as unknown as D1Database };
		const { retried } = await consume([event(newRoute(), { service: "uncached" })], testEnv);
		expect(retried).toEqual(["m0"]);
	});

	it("acks events from a service nobody registered", async () => {
		const { acked } = await consume([event(newRoute(), { service: "unknown" })]);
		expect(acked).toEqual(["m0"]);
	});

	it("rejects a queue it doesn't know, so the batch is retried", async () => {
		await expect(consume([{}], env, "other")).rejects.toThrow("No consumer for queue other");
	});
});

describe("samples", () => {
	it("keeps the first event of a fingerprint and links it to the incident", async () => {
		const e = event(newRoute());
		await consume([e, e, e]);
		await consume([e]);
		expect(await sampleCount(e)).toBe(1);
		const key = (await incident(e))?.sample_r2_key as string;
		expect(await (await env.SAMPLES.get(key))?.json()).toEqual(e);
	});

	it("keeps about 1% of the rest", async () => {
		const e = event(newRoute());
		await consume([e]);
		vi.mocked(Math.random).mockReturnValueOnce(0.009).mockReturnValueOnce(0.01);
		await consume([e, e, e]);
		expect(await sampleCount(e)).toBe(2);
	});

	it("doesn't retry, and so doesn't double count, when R2 fails", async () => {
		const e = event(newRoute());
		const SAMPLES = { put: () => Promise.reject(new Error("R2 down")) } as unknown as R2Bucket;
		const { acked } = await consume([e], { ...env, SAMPLES });
		expect(acked).toEqual(["m0"]);
		expect(await incident(e)).toMatchObject({ count: 1, sample_r2_key: null });
		await consume([e]);
		expect((await incident(e))?.sample_r2_key).toBeTruthy();
	});
});

describe("object identity", () => {
	it("names the object after org, service, environment and fingerprint", async () => {
		const e = event(newRoute());
		await consume([e]);
		const stub = env.INCIDENT.getByName(`default:svc:production:${await fingerprint(e)}`);
		const stored = await runInDurableObject(stub, (_, state) => state.storage.kv.get("incident"));
		expect(stored).toBeDefined();
	});
});
