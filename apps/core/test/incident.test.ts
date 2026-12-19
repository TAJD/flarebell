import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
import type { IncidentEvent, RecordInput, RuleConfig } from "../src/incident-types";
import { notifications, seedService } from "./helpers";

const RULE: RuleConfig = {
	count: 5,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

let nextId = 0;

function setup(options: { rule?: Partial<RuleConfig>; muted?: boolean } = {}) {
	const fingerprint = `fp-${nextId++}`;
	const stub = env.INCIDENT.getByName(`svc:${fingerprint}`);
	const input = (events: IncidentEvent[]): RecordInput => ({
		incident: {
			orgId: "default",
			serviceId: "svc",
			serviceName: "api",
			environment: "production",
			fingerprint,
			title: "TypeError in GET /issues/:id",
		},
		rule: { ...RULE, ...options.rule },
		muted: options.muted ?? false,
		events,
	});
	return {
		stub,
		record: (count: number, event: Partial<IncidentEvent> = {}) =>
			stub.record(input([{ count, timestamp: seconds(), ...event }])),
		row: () =>
			env.DB.prepare("SELECT * FROM incidents WHERE fingerprint = ?")
				.bind(fingerprint)
				.first<IncidentRow>(),
		alarmAt: () => runInDurableObject(stub, (_, state) => state.storage.getAlarm()),
	};
}

const transitions = async () => (await notifications.sent()).map((m) => m.transition);

beforeAll(() => seedService());
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("count rule", () => {
	it("stays quiet below the threshold", async () => {
		const { record, row } = setup();
		expect(await record(4)).toMatchObject({ state: "observing", needsSample: true });
		expect(await transitions()).toEqual([]);
		expect(await row()).toMatchObject({ state: "observing", count: 4 });
	});

	it("opens when the count is reached across several calls", async () => {
		const { record, row } = setup();
		await record(2, { version: { id: "v1", tag: "v0.1.0" } });
		await record(3, { version: { id: "v2" } });
		const [message] = await notifications.sent();
		expect(message).toMatchObject({
			transition: "open",
			hourlyCap: 20,
			incident: { count: 5, serviceName: "api", firstSeenVersion: { id: "v1", tag: "v0.1.0" } },
		});
		expect(await row()).toMatchObject({
			id: message.incident.id,
			state: "open",
			count: 5,
			first_seen_version: "v1",
		});
	});

	it("forgets events older than the window", async () => {
		const { record } = setup();
		await record(4);
		advance(6);
		expect(await record(4)).toMatchObject({ state: "observing" });
		expect(await record(1)).toMatchObject({ state: "open" });
		expect((await notifications.sent())[0].incident.count).toBe(5);
	});

	it("uses the rule's own count and window", async () => {
		const { record } = setup({ rule: { count: 2, windowMin: 60 } });
		await record(1);
		advance(20);
		expect(await record(1)).toMatchObject({ state: "open" });
	});

	it("records but never opens when the rule is off", async () => {
		const { record, row } = setup({ rule: { enabled: false } });
		await record(100);
		expect(await transitions()).toEqual([]);
		expect(await row()).toMatchObject({ state: "observing", count: 100 });
	});

	it("tracks a muted environment without notifying", async () => {
		const { record, row } = setup({ muted: true });
		await record(100);
		expect(await transitions()).toEqual([]);
		expect(await row()).toMatchObject({ state: "open", count: 100 });
	});
});

describe("while open", () => {
	it("sends one notification for 1,000 events", async () => {
		const { record } = setup();
		await Promise.all(Array.from({ length: 1000 }, () => record(1)));
		expect(await transitions()).toEqual(["open"]);
	});

	it("sends one still-firing update per cooldown, with the full count", async () => {
		const { stub, record } = setup();
		await record(5);
		advance(10);
		await record(100);
		expect(await transitions()).toEqual(["open"]);

		advance(20);
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "still_firing"]);
		expect((await notifications.sent())[1].incident.count).toBe(105);

		await record(1);
		expect(await transitions()).toEqual(["open", "still_firing"]);
	});

	it("updates D1 every 5 minutes, not on every event", async () => {
		const { stub, record, row } = setup();
		await record(5);
		await record(10);
		expect(await row()).toMatchObject({ count: 5 });
		advance(5);
		await runDurableObjectAlarm(stub);
		expect(await row()).toMatchObject({ count: 15 });
	});

	it("stops updates once acked, and still resolves", async () => {
		const { stub, record, row } = setup();
		await record(5);
		expect(await stub.ack()).toBe(true);
		expect(await stub.ack()).toBe(false);
		expect(await row()).toMatchObject({ state: "acked" });

		advance(45);
		await record(50);
		expect(await transitions()).toEqual(["open"]);
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});
});

describe("after a quiet period", () => {
	it("expires an incident that never opened", async () => {
		const { stub, record, row, alarmAt } = setup();
		await record(1);
		expect(await alarmAt()).toBe((seconds() + 30 * 60) * 1000);
		advance(30);
		await runDurableObjectAlarm(stub);
		expect(await row()).toMatchObject({ state: "expired" });
		expect(await alarmAt()).toBeNull();

		await record(1);
		expect(await row()).toMatchObject({ state: "observing", count: 2 });
		expect(await transitions()).toEqual([]);
	});

	it("resolves once", async () => {
		const { stub, record, row, alarmAt } = setup();
		await record(5);
		advance(59);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		advance(1);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
		expect(await row()).toMatchObject({ state: "resolved" });
		expect(await alarmAt()).toBeNull();
		expect(await runDurableObjectAlarm(stub)).toBe(false);
	});

	it("regresses when the rule is met again, not on a single event", async () => {
		const { stub, record } = setup();
		await record(500);
		advance(60);
		await runDurableObjectAlarm(stub);

		expect(await record(1)).toMatchObject({ state: "resolved" });
		expect(await record(6)).toMatchObject({ state: "regressed" });
		expect(await transitions()).toEqual(["open", "resolved", "regressed"]);
		expect((await notifications.sent())[2].incident.count).toBe(7);
	});
});

describe("when a dependency fails", () => {
	it("keeps the notification and sends it once the queue is back", async () => {
		const { stub, record, alarmAt } = setup();
		await notifications.fail(true);
		expect(await record(5)).toMatchObject({ state: "open" });
		expect(await alarmAt()).toBe((seconds() + 30) * 1000);

		await notifications.fail(false);
		advance(1);
		await runDurableObjectAlarm(stub);
		await record(1);
		expect(await transitions()).toEqual(["open"]);
	});

	it("gives up retrying after 10 failures, then sends with the next event", async () => {
		const { stub, record, alarmAt } = setup({ rule: { resolveAfterMin: 10_000 } });
		await notifications.fail(true);
		await record(5);
		const delays: number[] = [];
		for (let i = 0; i < 10; i++) {
			const next = (await alarmAt()) as number;
			delays.push(next / 1000 - seconds());
			vi.setSystemTime(next);
			await runDurableObjectAlarm(stub);
		}
		expect(delays).toEqual([30, 60, 120, 240, 480, 960, 1920, 3600, 3600, 3600]);
		expect((await alarmAt()) as number).toBeGreaterThan(Date.now() + 24 * 3600 * 1000);

		await notifications.fail(false);
		await record(1);
		expect((await transitions())[0]).toBe("open");
	});
});

describe("acknowledging", () => {
	it("sends no reminder after an ack, and still sends the automatic resolve", async () => {
		const { stub, record } = setup();
		await record(5);
		expect(await stub.ack()).toBe(true);
		advance(40);
		await record(50);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});
});

describe("resolving by hand", () => {
	const totalOf = (stub: ReturnType<typeof setup>["stub"]) =>
		runInDurableObject(
			stub,
			(_, state) => state.storage.kv.get<{ total: number }>("incident")?.total
		);

	it("resolves an open alert without sending anything and syncs D1", async () => {
		const { stub, record, row, alarmAt } = setup();
		await record(5);
		expect(await stub.resolve()).toBe(true);
		expect(await transitions()).toEqual(["open"]);
		expect(await row()).toMatchObject({ state: "resolved" });
		expect(await alarmAt()).toBeNull();
		expect(await runDurableObjectAlarm(stub)).toBe(false);
		expect(await stub.resolve()).toBe(false);
	});

	it("resolves a regressed alert", async () => {
		const { stub, record, row } = setup();
		await record(500);
		advance(60);
		await runDurableObjectAlarm(stub);
		await record(6);
		expect(await transitions()).toEqual(["open", "resolved", "regressed"]);
		expect(await stub.resolve()).toBe(true);
		expect(await transitions()).toEqual(["open", "resolved", "regressed"]);
		expect(await row()).toMatchObject({ state: "resolved" });
	});

	it("resolves an acked alert", async () => {
		const { stub, record, row } = setup();
		await record(5);
		await stub.ack();
		expect(await stub.resolve()).toBe(true);
		expect(await transitions()).toEqual(["open"]);
		expect(await row()).toMatchObject({ state: "resolved" });
	});

	it("does nothing for an alert that is not active", async () => {
		const unseen = setup();
		expect(await unseen.stub.resolve()).toBe(false);

		const observing = setup();
		await observing.record(1);
		expect(await observing.stub.resolve()).toBe(false);
		expect(await observing.row()).toMatchObject({ state: "observing" });

		const expired = setup();
		await expired.record(1);
		advance(30);
		await runDurableObjectAlarm(expired.stub);
		expect(await expired.stub.resolve()).toBe(false);
		expect(await expired.row()).toMatchObject({ state: "expired" });

		const resolved = setup();
		await resolved.record(5);
		await resolved.stub.resolve();
		expect(await resolved.stub.resolve()).toBe(false);
		expect(await transitions()).toEqual(["open"]);
	});

	it("counts a late error towards the total but does not reopen the alert", async () => {
		const { stub, record, row } = setup({ rule: { count: 1 } });
		await record(1);
		await stub.resolve();
		expect(await record(1, { timestamp: seconds() - 5 })).toMatchObject({ state: "resolved" });
		expect(await transitions()).toEqual(["open"]);
		expect(await totalOf(stub)).toBe(2);
		expect(await row()).toMatchObject({ state: "resolved" });
	});

	it("reopens as regressed on a new error, with one message", async () => {
		const { stub, record } = setup({ rule: { count: 1 } });
		await record(1);
		await stub.resolve();
		vi.setSystemTime(Date.now() + 1000);
		expect(await record(1)).toMatchObject({ state: "regressed" });
		expect(await transitions()).toEqual(["open", "regressed"]);
	});

	it("counts an error from the same second as the resolve", async () => {
		const { stub, record } = setup({ rule: { count: 1 } });
		await record(1);
		await stub.resolve();
		expect(await record(1)).toMatchObject({ state: "regressed" });
		expect(await transitions()).toEqual(["open", "regressed"]);
	});
});

describe("samples", () => {
	it("asks for a sample until one is attached, and keeps the first", async () => {
		const { stub, record, row } = setup();
		expect(await record(1)).toMatchObject({ needsSample: true });
		await stub.attachSample("samples/first.json");
		await stub.attachSample("samples/second.json");
		expect(await record(1)).toMatchObject({ needsSample: false });
		expect(await row()).toMatchObject({ sample_r2_key: "samples/first.json" });
	});
});
