// The operator's emails about Flarebell's own problems: one when it starts, one when it's over.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { EmailFailure } from "../src/notifier/email";
import { reportSelf } from "../src/notifier/self";
import { cleanUp } from "../src/services/retention";
import { emails, forgetProblems, problems, tomorrowAt } from "./helpers";

const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

// A day of its own for each test, as each copy of the Worker remembers what it just reported.
let start = tomorrowAt(9);

const seconds = () => Math.floor(Date.now() / 1000);
const subjects = async () => (await emails.sent()).map((e) => e.subject);
const dueAt = () => runInDurableObject(problems, (_, state) => state.storage.getAlarm());

/** Lets `time` pass, and runs each alarm when it is due. */
async function pass(time: number) {
	const end = seconds() + time;
	for (let runs = 0; ; runs++) {
		const due = await dueAt();
		if (due === null || due > end * 1000) break;
		// More means an alarm that is due again at once.
		expect(runs).toBeLessThan(60);
		vi.setSystemTime(Math.max(due, Date.now()));
		await runDurableObjectAlarm(problems);
	}
	vi.setSystemTime(end * 1000);
}

/** The same error every `every` seconds, for `time`. */
async function failFor(time: number, every: number, err: Error, where = "consumer") {
	for (let passed = 0; passed < time; passed += every) {
		await reportSelf(env, where, err);
		await pass(every);
	}
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.spyOn(console, "error").mockImplementation(() => {});
	start += 30 * DAY;
	vi.setSystemTime(start * 1000);
	await forgetProblems();
	await emails.reset();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("a problem in Flarebell", () => {
	it("that lasts for hours sends one email when it starts and one when it's over", async () => {
		await reportSelf(env, "consumer", new Error("D1 failed for row 17"));
		const [first, ...more] = await emails.sent();
		expect(more).toEqual([]);
		expect(first).toMatchObject({
			to: "operator@flarebell.test",
			subject: "Flarebell hit an error in consumer: Error",
		});
		expect(first.text).toContain("D1 failed for row 17");
		await pass(HOUR);

		await failFor(5 * HOUR, HOUR, new Error("D1 failed for row 18"));
		expect(await emails.sent()).toHaveLength(1);

		await pass(DAY);
		const [, over, ...others] = await emails.sent();
		expect(others).toEqual([]);
		expect(over.subject).toBe("Flarebell's error in consumer is over: Error");
		expect(over.text).toMatch(/failed between 09:00 and 14:00 UTC on .*, for 5 hours\./);
		expect(over.text).toContain("It hasn't happened for 1 hour 30 minutes");
		expect(await dueAt()).toBeNull();
	});

	it("is one problem wherever it shows, and the last email says where", async () => {
		const err = new Error("D1 is down");
		for (const where of ["consumer", "notifier", "consumer"]) await reportSelf(env, where, err);
		await pass(DAY);
		expect(await emails.sent()).toHaveLength(2);
		expect((await emails.sent())[1].text).toContain("It happened in consumer, notifier.");
	});

	it("is reported separately from another at the same time", async () => {
		await reportSelf(env, "consumer", new Error("D1 is down"));
		await pass(HOUR);
		await reportSelf(env, "incident", new TypeError("the queue is full"));
		expect(await subjects()).toEqual([
			"Flarebell hit an error in consumer: Error",
			"Flarebell hit an error in incident: TypeError",
		]);
		await pass(40 * MIN);
		expect(await subjects()).toHaveLength(3);
		await pass(DAY);
		expect((await subjects()).slice(2)).toEqual([
			"Flarebell's error in consumer is over: Error",
			"Flarebell's error in incident is over: TypeError",
		]);
	});

	it("that keeps stopping and starting doesn't send an email each time", async () => {
		await failFor(12 * HOUR, 80 * MIN, new Error("D1 comes and goes"));
		expect(await emails.sent()).toHaveLength(1);
		await pass(DAY);
		expect(await emails.sent()).toHaveLength(2);
	});

	it("that comes back after it was over is a new one", async () => {
		await failFor(2 * HOUR, 2 * HOUR, new Error("D1 is down"));
		await reportSelf(env, "consumer", new Error("D1 is down"));
		expect(await emails.sent()).toHaveLength(3);
	});

	it("that happened once says when, not for how long", async () => {
		await reportSelf(env, "clean-up", new Error("once"));
		await pass(DAY);
		expect((await emails.sent())[1].text).toMatch(/itself failed at 09:00 UTC on [^,]*\.\n/);
	});

	it("each night is one problem, not a new one every night", async () => {
		const wrong = { ...env, INCIDENT_RETENTION_DAYS: "7" };
		vi.setSystemTime((start - 6 * HOUR) * 1000);
		for (let night = 0; night < 4; night++) {
			await cleanUp(wrong, Date.now());
			await pass(DAY);
		}
		expect(await emails.sent()).toHaveLength(1);
		await pass(DAY);
		expect(await emails.sent()).toHaveLength(2);
		expect((await emails.sent())[1].text).toContain("It hasn't happened for 26 hours");
	});

	it("that couldn't be emailed when it started is told as soon as it can be", async () => {
		await emails.fail(true);
		await reportSelf(env, "incident", new Error("queue down"));
		await pass(20 * MIN);
		await emails.fail(false);
		await pass(5 * MIN);
		expect(await subjects()).toEqual(["Flarebell hit an error in incident: Error"]);
	});

	it("that couldn't be emailed until it was over sends one email", async () => {
		await emails.fail(true);
		await reportSelf(env, "incident", new Error("queue down"));
		await pass(3 * HOUR);
		await emails.fail(false);
		await pass(DAY);
		expect(await subjects()).toEqual(["Flarebell's error in incident is over: Error"]);
	});

	it("is still emailed when it can't be kept", async () => {
		const broken = {
			...env,
			TOKEN_REPLAY: {
				getByName: () => ({ report: () => Promise.reject(new Error("no object")) }),
			} as unknown as Env["TOKEN_REPLAY"],
		};
		await emails.fail(true);
		await reportSelf(broken, "consumer", new Error("not kept"));
		await emails.fail(false);
		await pass(MIN);
		await reportSelf(broken, "consumer", new Error("not kept"));
		expect(await subjects()).toEqual(["Flarebell hit an error in consumer: Error"]);
	});
});

describe("when email itself is the problem", () => {
	const down = new EmailFailure("E_INTERNAL_SERVER_ERROR: no");

	it("sends one email once it works again, saying when it didn't", async () => {
		await emails.fail(true);
		await failFor(15 * MIN, 5 * MIN, down, "notifier");
		await pass(3 * HOUR);
		expect(await emails.sent()).toEqual([]);
		await emails.fail(false);
		await pass(5 * MIN);
		const [email, ...more] = await emails.sent();
		expect(more).toEqual([]);
		expect(email.subject).toBe("Flarebell can send email again");
		expect(email.text).toMatch(/between 09:00 and 12:1\d UTC on .*, for 3 hours 1\d minutes\./);
		await pass(DAY);
		expect(await emails.sent()).toHaveLength(1);
	});

	it("is one problem whatever the errors say, and however often it stops", async () => {
		await reportSelf(env, "notifier", down);
		await pass(20 * MIN);
		await reportSelf(env, "notifier", new EmailFailure("E_THROTTLED: slow down"));
		await pass(20 * MIN);
		expect(await emails.sent()).toEqual([]);
		await pass(DAY);
		expect(await subjects()).toEqual(["Flarebell can send email again"]);
	});

	it("is given up after a week", async () => {
		await emails.fail(true);
		await reportSelf(env, "notifier", down);
		vi.setSystemTime((start + 7 * DAY) * 1000);
		await runDurableObjectAlarm(problems);
		expect(await dueAt()).not.toBeNull();
		vi.setSystemTime((start + 7 * DAY + 5 * MIN) * 1000);
		await runDurableObjectAlarm(problems);
		expect(await dueAt()).toBeNull();
	});
});
