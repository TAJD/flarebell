// Alerts already saved by v0.3.0 carry on. Each one is written out as v0.3.0 stored it.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { RecordInput } from "../src/incident-types";
import { ahead, notifications, runDue, seedService } from "./helpers";

const T = Math.floor(ahead() / 1000);
const RULE = {
	count: 5,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};

const identity = (fingerprint: string) => ({
	orgId: "default",
	serviceId: "svc",
	serviceName: "api",
	environment: "production",
	fingerprint,
	title: "TypeError in GET /issues/:id",
});

const opened = (fingerprint: string) => ({
	id: `id-${fingerprint}`,
	incident: identity(fingerprint),
	rule: RULE,
	muted: false,
	state: "open",
	total: 8,
	count: 8,
	since: T - 60,
	firstSeenAt: T - 60,
	lastSeenAt: T,
	firstSeenVersion: { id: "v1", tag: "v0.3.0" },
	error: { name: "TypeError", message: "boom" },
	notifiedAt: T,
	notifiedCount: 5,
	syncedAt: T,
	syncedTotal: 8,
	dirty: false,
	retries: 0,
	openedAt: T,
	reminders: 0,
});

async function stored(fingerprint: string, saved: object, buckets: [number, number][] = []) {
	const stub = env.INCIDENT.getByName(`v030:${fingerprint}`);
	await runInDurableObject(stub, async (_, state) => {
		state.storage.kv.put("incident", saved);
		for (const [second, count] of buckets) {
			state.storage.sql.exec("INSERT INTO buckets VALUES (?, ?)", second, count);
		}
		await state.storage.setAlarm(Date.now() + 1000);
	});
	const input: RecordInput = {
		incident: identity(fingerprint),
		rule: RULE,
		muted: false,
		events: [{ count: 1, timestamp: T }],
	};
	return {
		stub,
		record: () =>
			stub.record({ ...input, events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }] }),
		read: () =>
			runInDurableObject(stub, (_, state) =>
				state.storage.kv.get<Record<string, unknown>>("incident")
			),
	};
}

const at = (minutes: number) => vi.setSystemTime((T + minutes * 60) * 1000);
const sent = () => notifications.sent();

beforeAll(() => seedService());
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	at(0);
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("an alert saved by v0.3.0", () => {
	it("sends its reminder and then resolves, saved in the same shape", async () => {
		const saved = opened("open");
		const { stub, read } = await stored("open", saved);
		at(30);
		await runDurableObjectAlarm(stub);
		expect((await sent())[0]).toMatchObject({
			transition: "still_firing",
			at: T + 1800,
			incident: {
				id: "id-open",
				fingerprint: "open",
				count: 8,
				since: T - 60,
				firstSeenVersion: { id: "v1", tag: "v0.3.0" },
				error: { name: "TypeError", message: "boom" },
			},
			hourlyCap: 20,
			reminder: { nextInMin: 60 },
		});
		at(60);
		await runDurableObjectAlarm(stub);
		expect((await sent()).map((m) => m.transition)).toEqual(["still_firing", "resolved"]);

		// D1 gives the alert its row's id, which here is the one it already had.
		expect(await read()).toEqual({
			...saved,
			state: "resolved",
			resolvedAt: T + 3600,
			notifiedAt: T + 3600,
			notifiedCount: 8,
			syncedAt: expect.any(Number),
			reminders: 0,
			retryAt: undefined,
		});
		const { results } = await env.DB.prepare(
			`SELECT h.kind, h.at FROM incident_history h
			JOIN incidents i ON i.org_id = h.org_id AND i.id = h.incident_id
			WHERE h.org_id = 'default' AND i.fingerprint = 'open'`
		).all();
		expect(results).toEqual([{ kind: "resolved", at: T + 3600 }]);
	});

	it("tells a team's webhook what happens to it next", async () => {
		const bodies: string[] = [];
		const outbound = vi.spyOn(globalThis, "fetch").mockImplementation(async (_, init) => {
			bodies.push(String(init?.body));
			return new Response(null, { status: 204 });
		});
		await env.DB.prepare(
			`INSERT INTO webhooks (id, org_id, team_id, name, url, secret, created_at)
			VALUES ('hook', 'default', 'team-svc', 'pager', 'https://hooks.example/x', 'whsec_c2VjcmV0', 1)`
		).run();
		const { stub } = await stored("hooked", opened("hooked"));
		at(1);
		await stub.ack("sam@example.com");
		await runDue(stub);
		expect(JSON.parse(bodies[0])).toMatchObject({
			type: "alert.acknowledged",
			data: {
				alert: {
					status: "acknowledged",
					count: 8,
					first_seen_version: "v0.3.0",
					error: { name: "TypeError" },
				},
			},
		});
		outbound.mockRestore();
		await env.DB.prepare("DELETE FROM webhooks WHERE id = 'hook'").run();
	});

	it("can be acknowledged, keeping who did it", async () => {
		const { stub, record } = await stored("ack", opened("ack"));
		expect(await stub.ack("sam@example.com")).toBe(true);
		at(59);
		await record();
		expect(await sent()).toEqual([]);
		at(60);
		await record();
		expect((await sent())[0]).toMatchObject({
			transition: "still_firing",
			reminder: { nextInMin: 120, acked: { by: "sam@example.com", at: T } },
		});
	});

	it("from before reminders carried on only counts errors from now", async () => {
		const { reminders, ...old } = { ...opened("acked"), state: "acked" };
		const { stub, record } = await stored("acked", old);
		at(61);
		expect(await stub.ack()).toBe(false);
		await record();
		expect((await sent())[0]).toMatchObject({
			transition: "still_firing",
			incident: { count: 9 },
			reminder: { nextInMin: 120, acked: {} },
		});
	});

	it("still observing opens with the counts it had", async () => {
		const { openedAt, reminders, firstSeenVersion, error, ...observing } = {
			...opened("observing"),
			state: "observing",
			total: 4,
			count: 0,
			since: T,
			notifiedAt: 0,
			notifiedCount: 0,
		};
		const { record } = await stored("observing", observing, [[T - 60, 4]]);
		expect(await record()).toMatchObject({ state: "open", incidentId: "id-observing" });
		expect((await sent())[0]).toMatchObject({
			transition: "open",
			incident: { count: 5, since: T - 60 },
		});
	});

	it("that was resolved comes back as regressed", async () => {
		const resolved = { ...opened("resolved"), state: "resolved", resolvedAt: T };
		const { record } = await stored("resolved", resolved);
		at(1);
		for (let i = 0; i < 4; i++) await record();
		expect(await record()).toMatchObject({ state: "regressed" });
		expect((await sent()).map((m) => m.transition)).toEqual(["regressed"]);
	});

	// As v0.5.0 stored it too: neither had a mark.
	it("has no mark, and an error from a version gives it none", async () => {
		const { stub, read } = await stored("unmarked", opened("unmarked"));
		at(1);
		await stub.record({
			incident: identity("unmarked"),
			rule: RULE,
			muted: false,
			events: [{ count: 1, timestamp: T, version: { id: "v2" } }],
			newInVersion: { id: "v2", heardAt: T, errorAt: T },
			versions: [{ id: "v2", heardAt: T }],
		});
		expect(await read()).not.toHaveProperty("newInVersion");
		at(30);
		await runDurableObjectAlarm(stub);
		expect((await sent())[0].incident.newInVersion).toBeUndefined();
		const row = await env.DB.prepare(
			"SELECT new_in_version FROM incidents WHERE org_id = 'default' AND fingerprint = 'unmarked'"
		).first();
		expect(row).toEqual({ new_in_version: null });
	});

	it("is what a new alert is still saved as", async () => {
		const stub = env.INCIDENT.getByName("v030:new");
		const fingerprint = "new";
		await stub.record({
			incident: identity(fingerprint),
			route: "/issues/:id",
			rule: { ...RULE, count: 1 },
			muted: false,
			events: [{ count: 1, timestamp: T }],
		});
		const saved = await runInDurableObject(stub, (_, state) =>
			state.storage.kv.get<Record<string, unknown>>("incident")
		);
		const { firstSeenVersion, error, ...shape } = opened(fingerprint);
		expect(Object.keys(saved ?? {}).sort()).toEqual(
			[...Object.keys(shape), "firstSeenVersion", "error", "retryAt", "route"].sort()
		);
	});
});
