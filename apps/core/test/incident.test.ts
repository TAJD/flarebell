import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
import type {
	IncidentEvent,
	NotificationMessage,
	RecordInput,
	RuleConfig,
} from "../src/incident-types";
import { ahead, notifications, runDue, seedService } from "./helpers";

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
		input,
		record: async (count: number, event: Partial<IncidentEvent> = {}) => {
			const result = await stub.record(input([{ count, timestamp: seconds(), ...event }]));
			await runDue(stub);
			return result;
		},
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
	vi.setSystemTime(ahead());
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
		const { stub, input, row } = setup();
		const batch = () => stub.record(input([{ count: 20, timestamp: seconds() }]));
		await Promise.all(Array.from({ length: 50 }, batch));
		// D1 is behind until the next sync.
		advance(5);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		expect(await row()).toMatchObject({ count: 1000 });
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

	it("gives up retrying after 30 failures, then sends with the next event", async () => {
		// Both of the alert's own timers are past the retries.
		const rule = { resolveAfterMin: 10_000, cooldownMin: 10_000 };
		const { stub, record, alarmAt } = setup({ rule });
		await notifications.fail(true);
		await record(5);
		const delays: number[] = [];
		for (let i = 0; i < 30; i++) {
			const next = (await alarmAt()) as number;
			delays.push(next / 1000 - seconds());
			vi.setSystemTime(next);
			await runDurableObjectAlarm(stub);
		}
		expect(delays).toEqual([30, 60, 120, 240, 480, 960, 1920, ...Array(23).fill(3600)]);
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
		await runDue(stub);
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

describe("late errors", () => {
	const ago = (minutes: number) => ({ timestamp: seconds() - minutes * 60 });
	const HOUR = 60;
	const DAY = 24 * HOUR;
	const first = async () => (await notifications.sent())[0].incident;

	it.each([6, 60])("opens on the first error, %i minutes late", async (minutes) => {
		const { record } = setup({ rule: { count: 1 } });
		const event = ago(minutes);
		expect(await record(1, event)).toMatchObject({ state: "open" });
		expect(await first()).toMatchObject({
			count: 1,
			since: event.timestamp,
			firstSeenAt: event.timestamp,
			lastSeenAt: event.timestamp,
		});
	});

	it("opens when enough happened within one period, spread over several calls", async () => {
		const { record } = setup();
		const since = ago(62).timestamp;
		await record(2, ago(60));
		await record(2, ago(62));
		expect(await record(1, ago(58))).toMatchObject({ state: "open" });
		expect(await first()).toMatchObject({ count: 5, since });
	});

	it("opens when enough happened within one period, in one call", async () => {
		const { stub, input } = setup();
		const events = [62, 61, 60, 59, 58].map((minutes) => ({ count: 1, ...ago(minutes) }));
		expect(await stub.record(input(events))).toMatchObject({ state: "open" });
	});

	it("stays quiet when no period holds enough", async () => {
		const { record } = setup();
		for (const minutes of [80, 70, 60, 50, 45]) await record(1, ago(minutes));
		expect(await record(1, ago(40))).toMatchObject({ state: "observing" });
		expect(await transitions()).toEqual([]);
	});

	it("counts later errors too once a period qualifies", async () => {
		const { stub, input } = setup();
		const events = [ago(60), ago(30), ago(10)].map((event, i) => ({
			count: i === 0 ? 5 : 1,
			...event,
		}));
		await stub.record(input(events));
		expect(await first()).toMatchObject({
			count: 7,
			since: events[0].timestamp,
			lastSeenAt: events[2].timestamp,
		});
	});

	it("moves first seen back in D1 for an earlier error", async () => {
		const { stub, record, row } = setup({ rule: { count: 1 } });
		await record(1);
		const event = ago(60);
		await record(1, event);
		advance(5);
		await runDurableObjectAlarm(stub);
		expect(await row()).toMatchObject({ first_seen_at: event.timestamp });
	});

	it("stays open for the resolve time after opening", async () => {
		const { stub, record, alarmAt } = setup({ rule: { count: 1 } });
		await record(1, ago(3 * HOUR));
		expect(await alarmAt()).toBe((seconds() + 60 * 60) * 1000);
		advance(59);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		advance(1);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("does not reopen after an automatic resolve for an error from before it", async () => {
		const { stub, record } = setup({ rule: { count: 1 } });
		await record(1);
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await record(1, ago(1))).toMatchObject({ state: "resolved" });
		advance(1);
		expect(await record(1)).toMatchObject({ state: "regressed" });
	});

	it("uses the arrival time for an error more than 7 days old", async () => {
		const { record } = setup({ rule: { count: 1 } });
		await record(1, ago(8 * DAY));
		expect(await first()).toMatchObject({ since: seconds(), lastSeenAt: seconds() });
	});

	it("keeps the time of an error just under 7 days old", async () => {
		const { record } = setup({ rule: { count: 1 } });
		const event = ago(7 * DAY - 1);
		await record(1, event);
		expect(await first()).toMatchObject({ since: event.timestamp });
	});

	it("can alert again when the sender's clock is stuck far in the past", async () => {
		const { stub, record } = setup({ rule: { count: 1 } });
		await record(1);
		await stub.resolve();
		advance(1);
		expect(await record(1, ago(365 * DAY))).toMatchObject({ state: "regressed" });
	});

	it("uses the arrival time for a time in the future", async () => {
		const { record } = setup({ rule: { count: 1 } });
		await record(1, ago(-HOUR));
		expect(await first()).toMatchObject({ since: seconds(), lastSeenAt: seconds() });
	});

	it("drops counts after 7 days", async () => {
		const { stub, record } = setup();
		await record(4);
		advance(8 * DAY);
		await record(1);
		const rows = await runInDurableObject(stub, (_, state) =>
			state.storage.sql.exec("SELECT second FROM buckets").toArray()
		);
		expect(rows).toEqual([{ second: seconds() }]);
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

describe("reminders", () => {
	/** Errors every `step` minutes; returns the minute of each reminder. */
	async function failing(alert: ReturnType<typeof setup>, step: number, until: number) {
		const sentAt: number[] = [];
		let seen = (await notifications.sent()).length;
		for (let minute = step; minute <= until; minute += step) {
			advance(step);
			await alert.record(1);
			const sent = await notifications.sent();
			if (sent.length > seen) sentAt.push(minute);
			seen = sent.length;
		}
		return sentAt;
	}
	const open = async (rule: Partial<RuleConfig> = {}) => {
		const alert = setup({ rule: { resolveAfterMin: 10_000, ...rule } });
		await alert.record(5);
		return alert;
	};
	const acked = async (rule: Partial<RuleConfig> = {}) => {
		const alert = await open(rule);
		await alert.stub.ack("sam@example.com");
		return alert;
	};
	const last = async () => (await notifications.sent()).at(-1) as NotificationMessage;

	it("get further apart while nobody has acknowledged", async () => {
		const alert = await open();
		expect(await failing(alert, 30, 1440)).toEqual([30, 90, 210, 510, 810, 1110, 1410]);
		expect((await last()).reminder).toEqual({ nextInMin: 300 });
	});

	it("carry on, further apart still, once acknowledged", async () => {
		const at = seconds();
		const alert = await acked();
		expect(await failing(alert, 60, 1920)).toEqual([60, 180, 480, 1920]);
		expect(await last()).toMatchObject({
			transition: "still_firing",
			reminder: { nextInMin: 1440, acked: { by: "sam@example.com", at } },
		});
	});

	it.each([
		["a short cooldown", 10, 10, [10, 70, 190, 490], [60, 180, 480]],
		["a long cooldown", 360, 360, [360, 720, 1080], [360, 720, 1080]],
	])("are never closer than %s allows", async (_, cooldownMin, step, openAt, ackedAt) => {
		const until = openAt.at(-1) as number;
		expect(await failing(await open({ cooldownMin }), step, until)).toEqual(openAt);
		const alert = await acked({ cooldownMin });
		expect(await failing(alert, step, ackedAt.at(-1) as number)).toEqual(ackedAt);
	});

	it.each([
		["open", open, 30],
		["acknowledged", acked, 60],
	])("are not sent for an %s alert without new errors", async (_, start, gap) => {
		const alert = await start();
		advance(gap * 3);
		await runDurableObjectAlarm(alert.stub);
		expect(await transitions()).toEqual(["open"]);
	});

	it.each([
		["open", open, 30, 60],
		["acknowledged", acked, 60, 120],
	])(
		"go straight away when an %s alert's error returns after the gap",
		async (_, start, first, second) => {
			const alert = await start();
			expect(await failing(alert, first, first)).toEqual([first]);
			advance(second + 30);
			await runDurableObjectAlarm(alert.stub);
			expect(await transitions()).toEqual(["open", "still_firing"]);
			await alert.record(1);
			expect(await transitions()).toEqual(["open", "still_firing", "still_firing"]);
		}
	);

	it("are sent by the alarm when errors stop before the gap ends", async () => {
		const alert = await acked();
		await alert.record(1);
		expect(await alert.alarmAt()).toBeLessThanOrEqual(Date.now() + 60 * 60_000);
		advance(60);
		await runDurableObjectAlarm(alert.stub);
		expect(await transitions()).toEqual(["open", "still_firing"]);
	});

	it("start again when the alert is resolved and comes back", async () => {
		const alert = await acked();
		await failing(alert, 60, 180);
		await alert.stub.resolve();
		advance(1);
		await alert.record(5);
		expect((await last()).transition).toBe("regressed");
		expect(await failing(alert, 30, 90)).toEqual([30, 90]);
		await alert.stub.ack("sam@example.com");
		expect(await failing(alert, 60, 180)).toEqual([60, 180]);
	});

	it("count from the last email for an alert acknowledged before the upgrade", async () => {
		const alert = await acked();
		await alert.record(3);
		await runInDurableObject(alert.stub, (_, state) => {
			const stored = state.storage.kv.get<Record<string, unknown>>("incident") ?? {};
			const { reminders, ackedAt, ackedBy, ...old } = stored;
			state.storage.kv.put("incident", old);
		});
		advance(90);
		await runDurableObjectAlarm(alert.stub);
		expect(await transitions()).toEqual(["open"]);
		await alert.record(1);
		expect(await last()).toMatchObject({ reminder: { nextInMin: 120, acked: {} } });
	});
});

describe("an alert saved before the app's fingerprint was kept", () => {
	it("gets it with its next saved change", async () => {
		const { stub, input, record, row } = setup({ rule: { count: 1 } });
		await record(1);
		expect(await row()).toMatchObject({ app_fingerprint: null });
		const next = input([{ count: 1, timestamp: seconds() }]);
		next.incident.appFingerprint = "card-declined";
		advance(10);
		await stub.record(next);
		expect(await row()).toMatchObject({ app_fingerprint: "card-declined" });
	});
});
