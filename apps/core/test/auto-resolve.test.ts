// A rule can leave alerts open until a person resolves them.

import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentRow } from "../src/db/schema";
import type { RecordInput, RuleConfig } from "../src/incident-types";
import { clearServiceConfig } from "../src/rules-cache";
import { ahead, notifications, runDue, seedService } from "./helpers";

const RULE: RuleConfig = {
	count: 1,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const transitions = async () => (await notifications.sent()).map((m) => m.transition);

let nextId = 0;

function setup(rule: Partial<RuleConfig> = {}) {
	const fingerprint = `auto-${nextId++}`;
	const stub = env.INCIDENT.getByName(`svc:${fingerprint}`);
	const input: RecordInput = {
		incident: {
			orgId: "default",
			serviceId: "svc",
			serviceName: "svc",
			environment: "production",
			fingerprint,
			title: "TypeError in GET /issues/:id",
		},
		route: "/issues/:id",
		rule: { ...RULE, ...rule },
		muted: false,
		events: [],
	};
	return {
		stub,
		record: async () => {
			const result = await stub.record({ ...input, events: [{ count: 1, timestamp: seconds() }] });
			await runDue(stub);
			return result;
		},
		row: () =>
			env.DB.prepare("SELECT * FROM incidents WHERE fingerprint = ?")
				.bind(fingerprint)
				.first<IncidentRow>(),
	};
}

beforeAll(() => seedService());
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(ahead());
	await notifications.reset();
});
afterEach(async () => {
	vi.useRealTimers();
	await env.DB.prepare("DELETE FROM rules WHERE org_id = 'default'").run();
	await clearServiceConfig(env, "svc");
});

describe("with automatic resolving off", () => {
	it("keeps a quiet alert open and sends no resolved email", async () => {
		await env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, params_json, auto_resolve, created_at, updated_at)
			VALUES ('off', 'default', 'svc', '{"count":1,"windowMin":5}', 0, 1, 1)`
		).run();
		await clearServiceConfig(env, "svc");
		const { stub, record, row } = setup({ autoResolve: false });
		await record();
		advance(30 * 24 * 60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "still_open"]);
		expect(await row()).toMatchObject({ state: "open", resolved_at: null, resolved_by: null });
	});

	it("applies to an alert already open when its resolve time comes", async () => {
		const { stub, record, row } = setup();
		await record();
		await env.DB.prepare(
			`INSERT INTO rules (id, org_id, service_id, params_json, auto_resolve, created_at, updated_at)
			VALUES ('off', 'default', 'svc', '{"count":1,"windowMin":5}', 0, 1, 1)`
		).run();
		await clearServiceConfig(env, "svc");
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		expect(await row()).toMatchObject({ state: "open" });
	});

	it("is resolved by a person, and the error returning emails again", async () => {
		const { stub, record, row } = setup({ autoResolve: false });
		await record();
		advance(120);
		expect(await stub.resolve("sam@x.test")).toBe(true);
		expect(await row()).toMatchObject({
			state: "resolved",
			resolved_at: seconds(),
			resolved_by: "sam@x.test",
		});

		advance(1);
		expect(await record()).toMatchObject({ state: "regressed" });
		expect(await transitions()).toEqual(["open", "regressed"]);
		expect(await row()).toMatchObject({ state: "regressed", resolved_at: null, resolved_by: null });
	});
});

describe("how an alert ended", () => {
	it("keeps no name when it went quiet, even after a person resolved it before", async () => {
		const { stub, record, row } = setup();
		await record();
		await stub.resolve("sam@x.test");
		advance(1);
		await record();
		advance(60);
		await runDurableObjectAlarm(stub);
		expect(await row()).toMatchObject({
			state: "resolved",
			resolved_at: seconds(),
			resolved_by: null,
		});
	});

	it("isn't guessed for an alert resolved before the upgrade", async () => {
		const { stub, record, row } = setup();
		await record();
		await stub.resolve("sam@x.test");
		await runInDurableObject(stub, (_, state) => {
			const { resolvedBy, ...saved } = state.storage.kv.get<Record<string, unknown>>(
				"incident"
			) as Record<string, unknown>;
			state.storage.kv.put("incident", saved);
		});
		await env.DB.prepare("UPDATE incidents SET resolved_at = NULL, resolved_by = NULL").run();
		await stub.attachSample("late");
		expect(await row()).toMatchObject({
			state: "resolved",
			sample_r2_key: "late",
			resolved_at: null,
			resolved_by: null,
		});
	});
});
