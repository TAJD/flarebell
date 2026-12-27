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
import { incidentName } from "../src/incident-types";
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

	it("titles a job that has no method or status", async () => {
		const route = `DatabaseBackupWorker-${nextRoute++}`;
		const e = event(route, {
			errorKind: "job",
			method: undefined,
			status: undefined,
			error: { name: "KeyError", message: "boom" },
		});
		await consume([{ ...e, count: 5 }]);
		expect(await incident(e)).toMatchObject({
			state: "open",
			title: `KeyError in job ${route}`,
			error_kind: "job",
		});
		expect((await notifications.sent())[0].incident.title).toBe(`KeyError in job ${route}`);
	});

	it("takes an event queued before kinds as a web request", async () => {
		const { errorKind, ...queued } = event(newRoute());
		await consume([queued]);
		expect(await incident(event(queued.route ?? ""))).toMatchObject({
			title: `TypeError in GET ${queued.route}`,
			error_kind: null,
		});
	});

	it("keeps one alert across kinds, and names it by the latest", async () => {
		const route = newRoute();
		const request = event(route);
		const job = event(route, { errorKind: "job" });
		expect(await fingerprint(job)).toBe(await fingerprint(request));
		await consume([{ ...request, count: 5 }]);
		await consume([job]);
		const stub = env.INCIDENT.getByName(
			incidentName("default", "svc", "production", await fingerprint(job))
		);
		await runInDurableObject(stub, (_, state) => {
			expect(state.storage.kv.get("incident")).toMatchObject({
				total: 6,
				incident: { errorKind: "job", title: `TypeError in job ${route}` },
			});
		});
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

	it("rejects a queue that only resembles a known one", async () => {
		for (const queue of ["fb-test-error-events-dlq", "myerror-events", "notifications-dlq"]) {
			await expect(consume([{}], env, queue)).rejects.toThrow(`No consumer for queue ${queue}`);
		}
	});

	it("records events from a queue named for a second copy", async () => {
		const e = event(newRoute());
		const { acked } = await consume([e], env, "fb-test-error-events");
		expect(acked).toEqual(["m0"]);
		expect(await incident(e)).not.toBeNull();
	});

	it("sends a second copy's notifications to the notifier", async () => {
		const { acked, retried } = await consume([{}], env, "fb-test-notifications");
		expect(acked).toEqual([]);
		expect(retried).toEqual(["m0"]);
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

describe("app status bookkeeping", () => {
	const DAY = 24 * 3600;
	const seconds = () => Math.floor(Date.now() / 1000);
	const heardAt = async () =>
		(
			await env.DB.prepare("SELECT last_heard_at AS at FROM services WHERE id = 'svc'").first<{
				at: number | null;
			}>()
		)?.at;
	const unregistered = async () =>
		(
			await env.DB.prepare(
				"SELECT name, last_seen_at AS seen, dropped FROM unregistered_services ORDER BY name"
			).all<{ name: string; seen: number; dropped: number }>()
		).results;
	const seedUnregistered = (name: string, seen: number) =>
		env.DB.prepare("INSERT INTO unregistered_services VALUES ('default', ?, ?, 1)")
			.bind(name, seen)
			.run();
	const ghost = (name: string, overrides: Partial<ErrorEventInput> = {}) =>
		event(newRoute(), { service: name, ...overrides });

	function watching(pattern: RegExp, onMatch: (sql: string) => void): Env {
		const DB = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						if (pattern.test(sql)) onMatch(sql);
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		return { ...env, DB };
	}

	const brokenOn = (pattern: RegExp) =>
		watching(pattern, () => {
			throw new Error("D1 is down");
		});

	beforeEach(async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		await env.DB.batch([
			env.DB.prepare("UPDATE services SET last_heard_at = NULL"),
			env.DB.prepare("DELETE FROM unregistered_services"),
		]);
	});
	afterEach(() => {
		vi.useRealTimers();
	});

	it("notes when a registered service was recorded, once per service per batch", async () => {
		const updates: string[] = [];
		const { acked } = await consume(
			[event(newRoute()), event(newRoute()), event(newRoute())],
			watching(/UPDATE services/, (sql) => updates.push(sql))
		);
		expect(acked).toEqual(["m0", "m1", "m2"]);
		expect(updates).toHaveLength(1);
		expect(await heardAt()).toBe(seconds());
	});

	it("leaves updated_at alone", async () => {
		await consume([event(newRoute())]);
		const row = await env.DB.prepare("SELECT updated_at FROM services WHERE id = 'svc'").first();
		expect(row).toEqual({ updated_at: 1 });
	});

	it("writes again only when the stored time is more than 5 minutes old", async () => {
		await consume([event(newRoute())]);
		const first = seconds();
		vi.setSystemTime((first + 300) * 1000);
		await consume([event(newRoute())]);
		expect(await heardAt()).toBe(first);
		vi.setSystemTime((first + 301) * 1000);
		await consume([event(newRoute())]);
		expect(await heardAt()).toBe(first + 301);
	});

	it("doesn't note a service whose events weren't recorded", async () => {
		const e = event(newRoute());
		const failing = {
			...env,
			INCIDENT: {
				getByName: () => ({ record: () => Promise.reject(new Error("object unavailable")) }),
			},
		} as unknown as Env;
		vi.spyOn(console, "error").mockImplementation(() => {});
		const { retried } = await consume([e], failing);
		expect(retried).toEqual(["m0"]);
		expect(await heardAt()).toBeNull();
	});

	it("logs and carries on when noting a service fails, so nothing is retried", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const e = event(newRoute());
		const { acked, retried } = await consume([e], brokenOn(/UPDATE services/));
		expect(acked).toEqual(["m0"]);
		expect(retried).toEqual([]);
		expect(await incident(e)).toMatchObject({ count: 1 });
		expect(logged).toHaveBeenCalledWith(
			"recording when an app was last heard from failed",
			expect.anything()
		);
	});

	it("notes an unregistered name once per batch with the errors dropped", async () => {
		const warned = vi.spyOn(console, "warn").mockImplementation(() => {});
		const { acked } = await consume([
			ghost("ghost-a", { count: 3 }),
			ghost("ghost-a", { count: 4 }),
			ghost("ghost-b"),
		]);
		expect(acked).toEqual(["m0", "m1", "m2"]);
		expect(warned).toHaveBeenCalledWith("dropped events for an unregistered service", {
			service: "ghost-a",
		});
		expect(await unregistered()).toEqual([
			{ name: "ghost-a", seen: seconds(), dropped: 7 },
			{ name: "ghost-b", seen: seconds(), dropped: 1 },
		]);
		await consume([ghost("ghost-a", { count: 2 })]);
		expect(await unregistered()).toMatchObject([{ name: "ghost-a", dropped: 9 }, {}]);
		expect(await heardAt()).toBeNull();
	});

	it("keeps only the name, the time and the count", async () => {
		await consume([ghost("ghost-a")]);
		const [row] = (await env.DB.prepare("SELECT * FROM unregistered_services").all()).results;
		expect(Object.keys(row).sort()).toEqual(["dropped", "last_seen_at", "name", "org_id"]);
	});

	it("stops adding new names at 50 but keeps updating the ones it has", async () => {
		for (let i = 0; i < 50; i++) {
			await seedUnregistered(`known-${String(i).padStart(2, "0")}`, seconds() - 60);
		}
		await consume([ghost("brand-new"), ghost("known-07", { count: 5 })]);
		const rows = await unregistered();
		expect(rows).toHaveLength(50);
		expect(rows.find((r) => r.name === "brand-new")).toBeUndefined();
		expect(rows.find((r) => r.name === "known-07")).toMatchObject({ dropped: 6 });
	});

	it("makes room for a new name by dropping rows not seen for 7 days", async () => {
		await seedUnregistered("stale", seconds() - 7 * DAY - 1);
		await seedUnregistered("recent", seconds() - 7 * DAY + 60);
		await consume([ghost("fresh")]);
		expect((await unregistered()).map((r) => r.name)).toEqual(["fresh", "recent"]);
	});

	it("saves a name of 100 characters and skips one that is longer", async () => {
		const { acked } = await consume([
			{ ...ghost("a".repeat(100)) },
			{ ...ghost("b"), service: "b".repeat(101) },
		]);
		expect(acked).toEqual(["m0", "m1"]);
		expect((await unregistered()).map((r) => r.name)).toEqual(["a".repeat(100)]);
	});

	it("logs and carries on when noting an unregistered name fails, so nothing is retried", async () => {
		vi.spyOn(console, "warn").mockImplementation(() => {});
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const { acked, retried } = await consume([ghost("ghost-a")], brokenOn(/unregistered_services/));
		expect(acked).toEqual(["m0"]);
		expect(retried).toEqual([]);
		expect(await unregistered()).toEqual([]);
		expect(logged).toHaveBeenCalledWith("recording an unregistered app failed", expect.anything());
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

describe("the app's own fingerprint", () => {
	it.each([
		["as sent", "checkout:card declined/42", "checkout:card declined/42"],
		["or nothing when it sends none", undefined, null],
	])("is kept %s", async (_, sent, kept) => {
		const e = event(newRoute(), { fingerprint: sent });
		await consume([e]);
		expect(await incident(e)).toMatchObject({ app_fingerprint: kept });
	});
});
