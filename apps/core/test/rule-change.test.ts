// A changed rule or app setting also applies to an alert that is already open.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ErrorKind } from "@flarebell/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { Incident } from "../src/incident";
import type { RecordInput, RuleConfig } from "../src/incident-types";
import { clearServiceConfig } from "../src/rules-cache";
import { ahead, notifications, runDue, seedService } from "./helpers";

const RULE: RuleConfig = {
	count: 5,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};
const ROUTE = "/issues/:id";

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const transitions = async () => (await notifications.sent()).map((m) => m.transition);

let nextApp = 0;

async function openAlert({
	route = ROUTE as string | null,
	errorKind = undefined as ErrorKind | undefined,
} = {}) {
	const app = `changing-${nextApp++}`;
	await seedService(app);
	const stub = env.INCIDENT.getByName(`${app}:fp`);
	const input = (count = 5): RecordInput => ({
		incident: {
			orgId: "default",
			serviceId: app,
			serviceName: app,
			environment: "production",
			fingerprint: "fp",
			errorKind,
			title: `TypeError in GET ${ROUTE}`,
		},
		route: route ?? undefined,
		rule: RULE,
		muted: false,
		events: [{ count, timestamp: seconds() }],
	});
	await stub.record(input());
	await runDue(stub);

	const change = async (sql: string, ...values: unknown[]) => {
		await env.DB.prepare(sql)
			.bind(...values)
			.run();
		await clearServiceConfig(env, app);
	};
	return {
		app,
		stub,
		input,
		change,
		setRule: (
			rule: Partial<RuleConfig>,
			pattern: string | null = null,
			kind: ErrorKind | null = null
		) => {
			const { count, windowMin, cooldownMin, resolveAfterMin, enabled } = { ...RULE, ...rule };
			return change(
				`INSERT INTO rules (id, org_id, service_id, route_pattern, params_json, cooldown_min,
					resolve_after_min, enabled, created_at, updated_at, error_kind)
				VALUES (?, 'default', ?, ?, ?, ?, ?, ?, 1, 1, ?)`,
				crypto.randomUUID(),
				app,
				pattern,
				JSON.stringify({ count, windowMin }),
				cooldownMin,
				resolveAfterMin,
				enabled ? 1 : 0,
				kind
			);
		},
		alarmAt: () => runInDurableObject(stub, (_, state) => state.storage.getAlarm()),
		/** Runs the alarm, doing `meanwhile` while it waits for the current rule. */
		alarmDuring: (meanwhile: (incident: Incident) => Promise<unknown>) =>
			runInDurableObject(stub, async (incident: Incident) => {
				const target = incident as unknown as { env: typeof env };
				const real = target.env;
				const KV = {
					get: async () => {
						await meanwhile(incident);
						return null;
					},
					put: async () => {},
				} as unknown as KVNamespace;
				target.env = { ...real, KV };
				try {
					await incident.alarm();
				} finally {
					target.env = real;
				}
			}),
	};
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(ahead());
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("a rule changed while an alert is open", () => {
	it("keeps the alert open for a longer quiet period", async () => {
		const { stub, setRule, alarmAt } = await openAlert();
		const lastSeen = seconds();
		await setRule({ resolveAfterMin: 600 });
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		expect(await alarmAt()).toBe((lastSeen + 600 * 60) * 1000);
		advance(540);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("applies a shorter quiet period when the alert is next due to do something", async () => {
		const { stub, input, setRule } = await openAlert();
		await stub.record(input(1));
		await setRule({ resolveAfterMin: 10 });
		advance(30);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("sends no reminder once the rule is switched off, and still resolves", async () => {
		const { stub, input, setRule } = await openAlert();
		await stub.record(input(1));
		await setRule({ enabled: false });
		advance(30);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		advance(30);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("uses the rule for the alert's own route", async () => {
		const { stub, setRule, alarmAt } = await openAlert();
		await setRule({ resolveAfterMin: 90 });
		await setRule({ resolveAfterMin: 600 }, "/issues/*");
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await alarmAt()).toBe((seconds() + 540 * 60) * 1000);
	});

	it.each([
		["a job", "job" as const, 600],
		// Saved without a kind, as an alert from before kinds is.
		["a web request", undefined, 90],
	])("uses the rule for its own kind of error, %s", async (_, errorKind, quiet) => {
		const { stub, setRule, alarmAt } = await openAlert({ errorKind });
		const lastSeen = seconds();
		await setRule({ resolveAfterMin: 600 }, null, "job");
		await setRule({ resolveAfterMin: 90 }, null, "request");
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await alarmAt()).toBe((lastSeen + quiet * 60) * 1000);
	});

	it("sends nothing once the app stops emailing that environment", async () => {
		const { app, stub, change } = await openAlert();
		await change(
			`UPDATE services SET alert_environments_json = '["staging"]' WHERE org_id = 'default' AND id = ?`,
			app
		);
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
	});

	it.each([
		["the app has been renamed", "UPDATE services SET name = name || '-new' WHERE id = ?"],
		["the rule can't be read", "UPDATE services SET alert_environments_json = '{' WHERE id = ?"],
	])("carries on with its saved rule when %s", async (_, sql) => {
		const { app, stub, setRule, change } = await openAlert();
		await setRule({ resolveAfterMin: 600 });
		await change(sql, app);
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("carries on with its saved rule when it has no route", async () => {
		const { stub, setRule } = await openAlert({ route: null });
		await setRule({ resolveAfterMin: 600 });
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});

	it("keeps an error that arrives while the rule is being read", async () => {
		const { input, alarmDuring } = await openAlert();
		advance(60);
		await alarmDuring((incident) => incident.record(input(1)));
		expect(await transitions()).toEqual(["open", "still_firing"]);
		expect((await notifications.sent())[1].incident.count).toBe(6);
	});

	it("keeps a resolve that arrives while the rule is being read", async () => {
		const { stub, alarmDuring } = await openAlert();
		advance(60);
		await alarmDuring((incident) => incident.resolve());
		expect(await transitions()).toEqual(["open"]);
		expect(await stub.resolve()).toBe(false);
	});

	it("finds the route of an error taken from the queue", async () => {
		const app = "queued";
		await seedService(app);
		const event = {
			v: 1,
			service: app,
			environment: "production",
			method: "GET",
			path: "/issues/42",
			status: 500,
			timestamp: seconds(),
			count: 5,
		};
		await recordEvents(env, [event as never]);
		const [message] = await notifications.sent();
		await env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, route_pattern, params_json, resolve_after_min,
				created_at, updated_at) VALUES ('queued-rule', 'default', ?, '/issues/*', ?, 600, 1, 1)`
		)
			.bind(app, JSON.stringify({ count: 5, windowMin: 5 }))
			.run();
		await clearServiceConfig(env, app);
		advance(30);
		const stub = env.INCIDENT.getByName(
			`default:${app}:production:${message.incident.fingerprint}`
		);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
	});
});
