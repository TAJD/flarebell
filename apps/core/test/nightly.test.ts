// A rule for jobs keeps a job that fails every night in one alert.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { ErrorEventSchema } from "@flarebell/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { IncidentRow } from "../src/db/schema";
import { clearServiceConfig } from "../src/rules-cache";
import { notifications, seedService, tomorrowAt } from "./helpers";

const NIGHT = tomorrowAt(2);
const DAY = 24 * 60 * 60;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

const HOUR = 60 * 60;
/** How long the job's rule waits before it ends the alert. */
const QUIET = 26 * HOUR;

/** An app whose nightly job fails now. */
async function job(app: string) {
	await seedService(app);
	// The app's own rule would end the alert 30 minutes after each failure.
	const rule = (kind: string | null, resolveAfterMin: number) =>
		env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, params_json, resolve_after_min, created_at, updated_at, error_kind)
			VALUES (?, 'default', ?, '{"count":1,"windowMin":5}', ?, 1, 1, ?)`
		).bind(crypto.randomUUID(), app, resolveAfterMin, kind);
	await env.DB.batch([rule(null, 30), rule("job", QUIET / 60)]);
	const fail = () =>
		recordEvents(env, [
			ErrorEventSchema.parse({
				service: app,
				errorKind: "job",
				route: "Shop.Workers.Backup",
				error: { name: "RuntimeError", message: "disk full" },
				timestamp: Date.now() / 1000,
			}),
		]);

	const stubs = () =>
		env.DB.prepare("SELECT * FROM incidents WHERE service_id = ?").bind(app).all<IncidentRow>();
	const stub = async () => {
		const [alert] = (await stubs()).results;
		return env.INCIDENT.getByName(`default:${app}:production:${alert.fingerprint}`);
	};
	/** Runs every alarm that falls due before `time`, then moves there. */
	const waitUntil = async (time: number) => {
		const object = await stub();
		for (let runs = 0; ; runs++) {
			const due = await runInDurableObject(object, (_, state) => state.storage.getAlarm());
			if (due === null || due >= time * 1000) break;
			// More than a few in a few days means an alarm that is due again at once.
			expect(runs).toBeLessThan(30);
			vi.setSystemTime(Math.max(due, Date.now()));
			await runDurableObjectAlarm(object);
		}
		vi.setSystemTime(time * 1000);
	};
	const changeRule = async (set: string) => {
		await env.DB.prepare(`UPDATE rules SET ${set} WHERE service_id = ? AND error_kind = 'job'`)
			.bind(app)
			.run();
		await clearServiceConfig(env, app);
	};

	vi.setSystemTime(NIGHT * 1000);
	await fail();
	return { fail, stubs, stub, waitUntil, changeRule };
}

/** What was emailed, and how long after the first failure. */
const sent = async () =>
	(await notifications.sent()).map((m) => [m.transition, m.at - NIGHT] as const);

it.each([
	[
		"at the same time",
		0,
		[
			["open", 0],
			["still_firing", DAY],
			["still_firing", 2 * DAY],
		],
	],
	// No "Still open" goes out just before the job fails again.
	[
		"a minute later each night",
		60,
		[
			["open", 0],
			["still_firing", DAY + 60],
			["still_firing", 2 * DAY + 120],
		],
	],
])("keeps one alert open across three nights, failing %s", async (_, later, expected) => {
	const { fail, stubs, waitUntil } = await job(`nightly-${later}`);
	for (const night of [1, 2]) {
		await waitUntil(NIGHT + night * (DAY + later));
		await fail();
	}
	expect(await sent()).toEqual(expected);
	expect((await stubs()).results).toMatchObject([{ state: "open" }]);

	// The job stops failing.
	const last = 2 * (DAY + later);
	await waitUntil(NIGHT + last + QUIET + HOUR);
	expect(await sent()).toEqual([...expected, ["resolved", last + QUIET]]);
});

it("sends an acknowledged quiet alert no reminder before it resolves itself", async () => {
	const { stub, waitUntil } = await job("acked");
	await (await stub()).ack("sam@x.test");
	await waitUntil(NIGHT + 2 * DAY);
	expect(await sent()).toEqual([
		["open", 0],
		["resolved", QUIET],
	]);
});

it.each([
	["turns automatic resolving off", "auto_resolve = 0"],
	["lengthens the quiet period", "resolve_after_min = 10080"],
])("brings the daily reminder back when a rule change %s", async (_, set) => {
	const { waitUntil, changeRule } = await job(set.split(" ")[0]);
	// Past the alarm that follows the first error, so only the one that would end the alert is left.
	await waitUntil(NIGHT + HOUR);
	await changeRule(set);
	await waitUntil(NIGHT + QUIET + DAY + HOUR);
	expect(await sent()).toEqual([
		["open", 0],
		["still_open", QUIET],
		["still_open", QUIET + DAY],
	]);
});

it("sends a muted alert that is unmuted no reminder before it resolves itself", async () => {
	const { stub, waitUntil } = await job("unmuted");
	await (await stub()).mute(null);
	await waitUntil(NIGHT + HOUR);
	await (await stub()).unmute();
	await waitUntil(NIGHT + 2 * DAY);
	expect(await sent()).toEqual([
		["open", 0],
		["resolved", QUIET],
	]);
});
