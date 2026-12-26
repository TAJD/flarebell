// An alert's error details are kept while it is open. The bucket deletes a sample 30 days after it
// was last written, so these check when the alert's object writes it again.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type { Incident } from "../src/incident";
import type { RecordInput, RuleConfig } from "../src/incident-types";
import { notifications, seedService } from "./helpers";

const RULE: RuleConfig = {
	count: 2,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
	autoResolve: false,
};
const DAY = 24 * 60;
const ERROR = { name: "TypeError", message: "boom", stack: "at f" };

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

let nextId = 0;

function setup(rule: Partial<RuleConfig> = {}, serviceId = "svc") {
	const fingerprint = `sample-${nextId++}`;
	const key = `samples/${fingerprint}.json`;
	const stub = env.INCIDENT.getByName(`svc:${fingerprint}`);
	const input = (count: number): RecordInput => ({
		incident: {
			orgId: "default",
			serviceId,
			serviceName: "api",
			environment: "production",
			fingerprint,
			title: "TypeError in GET /issues/:id",
		},
		rule: { ...RULE, ...rule },
		muted: false,
		events: [{ count, timestamp: seconds(), error: ERROR }],
	});
	const record = (count = 1) => stub.record(input(count));
	const inObject = <T>(run: (object: Incident, state: DurableObjectState) => T) =>
		runInDurableObject(stub, run);
	const save = async () => {
		await env.SAMPLES.put(key, "the sample", {
			httpMetadata: { contentType: "application/json" },
		});
		await stub.attachSample(key);
	};
	return {
		stub,
		key,
		record,
		input,
		save,
		inObject,
		/** An open alert with a stored sample. */
		opened: async () => {
			await record(2);
			await save();
		},
		/** Holds the bucket's reads open. `reading` settles once one is waiting. */
		holdReads: () =>
			inObject((object) => {
				let release = () => {};
				const gate = new Promise<null>((done) => {
					release = () => done(null);
				});
				const reading = new Promise<string>((started) => {
					vi.spyOn((object as unknown as { env: Env }).env.SAMPLES, "get").mockImplementation(
						() => {
							started("waiting for the bucket");
							return gate;
						}
					);
				});
				return { reading, release };
			}),
		writes: () =>
			inObject((object) => vi.spyOn((object as unknown as { env: Env }).env.SAMPLES, "put")),
		saved: () =>
			inObject((_, state) => state.storage.kv.get<Record<string, unknown>>("incident") ?? {}),
		/** As v0.3.0 and earlier saved it. */
		asSavedBefore: () =>
			inObject((_, state) => {
				const { sampleSavedAt, ...old } = state.storage.kv.get<Record<string, unknown>>(
					"incident"
				) as Record<string, unknown>;
				state.storage.kv.put("incident", old);
			}),
		alarm: () => runDurableObjectAlarm(stub),
		alarmAt: () => inObject((_, state) => state.storage.getAlarm()),
	};
}

beforeAll(() => seedService());
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the sample of an open alert", () => {
	it("is written again every 7 days, as it was", async () => {
		const { opened, writes, alarm, key } = setup();
		await opened();
		const put = await writes();

		advance(7 * DAY - 1);
		await alarm();
		expect(put).not.toHaveBeenCalled();
		advance(1);
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);

		const object = await env.SAMPLES.get(key);
		expect(await object?.text()).toBe("the sample");
		expect(object?.httpMetadata?.contentType).toBe("application/json");

		advance(7 * DAY - 1);
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
		advance(1);
		await alarm();
		expect(put).toHaveBeenCalledTimes(2);
	});

	it("has its own timer when nothing else is due", async () => {
		const { opened, stub } = setup({ enabled: true, cooldownMin: 100 * DAY });
		await opened();
		expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBe(
			(seconds() + 7 * DAY * 60) * 1000
		);
	});

	it("is replaced by the error that opens the alert", async () => {
		const { record, save } = setup();
		await record();
		await save();
		expect(await record()).toMatchObject({ state: "open", needsSample: true });
	});

	it("is saved anew when the alert comes back", async () => {
		const { stub, record, opened } = setup();
		await opened();
		advance(1);
		await stub.resolve("sam@example.com");
		expect(await record()).toMatchObject({ state: "resolved", needsSample: false });
		advance(1);
		expect(await record(2)).toMatchObject({ state: "regressed", needsSample: true });
	});

	it("is forgotten once it has gone, so the next error saves one", async () => {
		const { opened, record, alarm, key, writes } = setup();
		await opened();
		const put = await writes();
		await env.SAMPLES.delete(key);
		advance(7 * DAY);
		await alarm();
		expect(put).not.toHaveBeenCalled();
		expect(await record()).toMatchObject({ needsSample: true });
	});

	it("is tried again a day after the bucket fails, without holding up the alert", async () => {
		const { opened, record, writes, alarm, stub, alarmAt } = setup();
		await opened();
		const put = await writes();
		put.mockRejectedValueOnce(new Error("bucket unavailable"));
		vi.spyOn(console, "error").mockImplementation(() => {});

		advance(7 * DAY);
		await record();
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["open", "still_firing"]);

		advance(DAY - 1);
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
		advance(1);
		await alarm();
		expect(put).toHaveBeenCalledTimes(2);

		put.mockRejectedValueOnce(new Error("bucket unavailable"));
		advance(1);
		expect(await stub.resolve("sam@example.com")).toBe(true);
		await alarm();
		expect(put).toHaveBeenCalledTimes(3);
		expect(await alarmAt()).toBe((seconds() + DAY * 60) * 1000);
	});
});

describe("an answer about an alert", () => {
	it("does not wait for the sample when a person resolves it", async () => {
		const { opened, holdReads, stub } = setup();
		await opened();
		advance(1);
		const { reading, release } = await holdReads();
		expect(await Promise.race([stub.resolve("sam@example.com"), reading])).toBe(true);
		release();
	});

	it("does not wait for the sample when an error arrives and it is due", async () => {
		const { opened, holdReads, record } = setup();
		await opened();
		advance(7 * DAY);
		const { reading, release } = await holdReads();
		expect(await Promise.race([record(), reading])).toMatchObject({ state: "open" });
		release();
	});
});

describe("the sample of a deleted app's alert", () => {
	it("is left to expire, and the alert forgotten", async () => {
		await seedService("doomed");
		const { opened, writes, alarm, saved } = setup({}, "doomed");
		await opened();
		const put = await writes();
		await env.DB.batch([
			env.DB.prepare("DELETE FROM incidents WHERE service_id = 'doomed'"),
			env.DB.prepare("DELETE FROM services WHERE id = 'doomed'"),
		]);

		advance(7 * DAY);
		await alarm();
		expect(put).not.toHaveBeenCalled();
		expect(await saved()).toEqual({});
		expect(await alarm()).toBe(false);
	});
});

describe("the sample of a resolved alert", () => {
	it.each(["a person", "itself"])("is written once more when resolved by %s", async (by) => {
		const { opened, writes, alarm, stub, saved } = setup({ autoResolve: by === "itself" });
		await opened();
		const put = await writes();
		advance(60);
		if (by === "a person") {
			await stub.resolve("sam@example.com");
			advance(1);
		}
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
		expect((await saved()).sampleSavedAt).toBe(seconds());

		advance(8 * DAY);
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
	});

	it("is written when resolved, for an alert saved before the upgrade", async () => {
		const { opened, asSavedBefore, writes, alarm, stub } = setup();
		await opened();
		await asSavedBefore();
		const put = await writes();
		advance(1);
		await stub.resolve();
		await alarm();
		expect(put).toHaveBeenCalledTimes(1);
	});

	it("is left alone when the alert resolved before the upgrade", async () => {
		const { opened, asSavedBefore, writes, alarm, stub } = setup();
		await opened();
		advance(1);
		await stub.resolve();
		await asSavedBefore();
		const put = await writes();
		advance(DAY);
		await alarm();
		expect(put).not.toHaveBeenCalled();
	});
});

describe("an open alert saved before the upgrade", () => {
	it("has its sample written at once after its next error", async () => {
		const { opened, asSavedBefore, writes, record, inObject } = setup();
		await opened();
		await asSavedBefore();
		const put = await writes();
		// Already due, so the timer would run by itself: hold it back and run it here.
		const set = await inObject((_, state) =>
			vi.spyOn(state.storage, "setAlarm").mockResolvedValue()
		);
		await record();
		expect(put).not.toHaveBeenCalled();
		expect(set.mock.lastCall?.[0]).toBeLessThanOrEqual(Date.now());
		await inObject((object) => object.alarm());
		expect(put).toHaveBeenCalledTimes(1);
		await inObject((object) => object.alarm());
		expect(put).toHaveBeenCalledTimes(1);
	});
});

describe("the error message the alerts list shows", () => {
	const row = (key: string) =>
		env.DB.prepare(
			"SELECT error_message, resolve_after_min FROM incidents WHERE org_id = 'default' AND fingerprint = ?"
		)
			.bind(key.slice("samples/".length, -".json".length))
			.first();

	it("is stored with the alert's resolve time, and kept while the alert is open", async () => {
		const { opened, alarm, key } = setup();
		await opened();
		expect(await row(key)).toEqual({ error_message: "boom", resolve_after_min: 60 });
		advance(40 * DAY);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: "boom" });
	});

	it("is deleted 30 days after the alert is resolved", async () => {
		const { opened, stub, alarm, key } = setup();
		await opened();
		advance(1);
		await stub.resolve();
		await alarm();
		advance(30 * DAY - 2);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: "boom" });
		advance(2);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: null });
	});

	it("is deleted when an alert that never opened expires", async () => {
		const { record, alarm, key } = setup();
		await record();
		expect(await row(key)).toMatchObject({ error_message: "boom" });
		advance(30);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: null });
	});

	it("is deleted on a later try when the database fails", async () => {
		const { opened, stub, alarm, key, inObject } = setup();
		await opened();
		advance(1);
		await stub.resolve();
		await alarm();
		vi.spyOn(console, "error").mockImplementation(() => {});
		const prepare = await inObject((object) =>
			vi.spyOn((object as unknown as { env: Env }).env.DB, "prepare")
		);
		prepare.mockImplementationOnce(() => {
			throw new Error("database unavailable");
		});
		advance(30 * DAY);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: "boom" });
		advance(1);
		await alarm();
		expect(await row(key)).toMatchObject({ error_message: null });
	});

	it("is deleted when the time comes while an earlier save waits for the database", async () => {
		const { record, save, stub, alarm, key, inObject, saved } = setup();
		await record(2);
		advance(1);
		await stub.resolve();
		await alarm();
		advance(30 * DAY - 1);
		const { writing, release } = await inObject((object) => {
			const db = (object as unknown as { env: Env }).env.DB;
			const prepare = db.prepare.bind(db);
			let release = () => {};
			const gate = new Promise<void>((done) => {
				release = done;
			});
			const writing = new Promise<void>((started) => {
				let held = false;
				vi.spyOn(db, "prepare").mockImplementation((sql) => {
					const statement = prepare(sql);
					if (held || !sql.includes("INSERT INTO incidents")) return statement;
					held = true;
					return {
						bind: (...values: unknown[]) => ({
							first: async () => {
								started();
								await gate;
								return statement.bind(...values).first();
							},
						}),
					} as unknown as D1PreparedStatement;
				});
			});
			return { writing, release };
		});
		// Its sample arrives late, which saves the alert again.
		const late = save();
		await writing;
		advance(1);
		const timer = alarm();
		await vi.waitFor(async () => expect(await saved()).not.toHaveProperty("error"));
		// Workers only lets the object's own code wake what is waiting in it.
		await inObject(() => release());
		await Promise.all([late, timer]);
		expect(await row(key)).toMatchObject({ error_message: null });
	});

	it("is cut to 200 characters, without splitting one", async () => {
		const { stub, key, input } = setup();
		const long = input(1);
		long.events[0].error = { ...ERROR, message: `${"a".repeat(199)}\u{1F525}tail` };
		await stub.record(long);
		expect(await row(key)).toMatchObject({ error_message: "a".repeat(199) });
	});
});

describe("the last error an alert keeps for its emails", () => {
	it("is dropped 30 days after the alert is resolved", async () => {
		const { opened, stub, alarm, saved } = setup();
		await opened();
		advance(1);
		await stub.resolve();
		advance(30 * DAY - 1);
		await alarm();
		expect((await saved()).error).toEqual(ERROR);
		advance(1);
		await alarm();
		expect((await saved()).error).toBeUndefined();
		expect(await alarm()).toBe(false);
	});

	it("is dropped when an alert that never opened expires", async () => {
		const { record, alarm, saved } = setup();
		await record();
		advance(30);
		await alarm();
		expect(await saved()).toMatchObject({ state: "expired" });
		expect((await saved()).error).toBeUndefined();
	});
});
