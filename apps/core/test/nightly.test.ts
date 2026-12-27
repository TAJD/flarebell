// A rule for jobs keeps a job that fails every night in one alert.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { ErrorEventSchema } from "@flarebell/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { IncidentRow } from "../src/db/schema";
import { notifications, seedService } from "./helpers";

const NIGHT = Date.UTC(2027, 0, 1, 2) / 1000;
const DAY = 24 * 60 * 60;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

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
	// The daily reminder of a quiet alert goes out just before the job fails again.
	[
		"a minute later each night",
		60,
		[
			["open", 0],
			["still_open", DAY],
			["still_firing", DAY + 30 * 60],
			["still_firing", 2 * DAY + 120],
		],
	],
])("keeps one alert open across three nights, failing %s", async (_, later, expected) => {
	const app = `nightly-${later}`;
	await seedService(app);
	// The app's own rule would end the alert 30 minutes after each failure.
	const rule = (kind: string | null, resolveAfterMin: number) =>
		env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, params_json, resolve_after_min, created_at, updated_at, error_kind)
			VALUES (?, 'default', ?, '{"count":1,"windowMin":5}', ?, 1, 1, ?)`
		).bind(crypto.randomUUID(), app, resolveAfterMin, kind);
	await env.DB.batch([rule(null, 30), rule("job", 1560)]);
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
	/** Runs every alarm that falls due before `time`, then moves there. */
	const waitUntil = async (time: number) => {
		const [alert] = (await stubs()).results;
		const stub = env.INCIDENT.getByName(`default:${app}:production:${alert.fingerprint}`);
		for (;;) {
			const due = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
			if (due === null || due >= time * 1000) break;
			vi.setSystemTime(Math.max(due, Date.now()));
			await runDurableObjectAlarm(stub);
		}
		vi.setSystemTime(time * 1000);
	};

	vi.setSystemTime(NIGHT * 1000);
	await fail();
	for (const night of [1, 2]) {
		await waitUntil(NIGHT + night * (DAY + later));
		await fail();
	}

	const sent = await notifications.sent();
	expect(sent.map((m) => [m.transition, m.at - NIGHT])).toEqual(expected);
	expect((await stubs()).results).toMatchObject([{ state: "open" }]);
});
