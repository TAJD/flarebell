// An open alert with no new errors is mentioned once a day until it ends.

import {
	createExecutionContext,
	createMessageBatch,
	env,
	getQueueResult,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { alertOperations, runOperation } from "../src/admin/operations";
import { incidentName, type RecordInput, type RuleConfig } from "../src/incident-types";
import worker from "../src/index";
import { clearServiceConfig } from "../src/rules-cache";
import { keyActor, type ServiceCtx } from "../src/services/context";
import { ahead, emails, notifications, runDue, seedMember, seedService } from "./helpers";

const RULE: RuleConfig = {
	count: 1,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
	autoResolve: false,
};

const HOUR = 60;
const DAY = 24 * HOUR;
const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);
const transitions = async () => (await notifications.sent()).map((m) => m.transition);

let nextId = 0;

/** Saves the app's rule, which an alarm reads again. */
async function saveRule(service: string, rule: RuleConfig) {
	await env.DB.prepare(
		`INSERT OR REPLACE INTO rules (id, org_id, service_id, params_json, cooldown_min,
			resolve_after_min, hourly_cap, auto_resolve, created_at, updated_at)
		VALUES (?, 'default', ?, ?, ?, ?, ?, ?, 1, 1)`
	)
		.bind(
			`rule-${service}`,
			service,
			JSON.stringify({ count: rule.count, windowMin: rule.windowMin }),
			rule.cooldownMin,
			rule.resolveAfterMin,
			rule.hourlyCap,
			Number(rule.autoResolve)
		)
		.run();
	await clearServiceConfig(env, service);
}

async function setup(overrides: Partial<RuleConfig> = {}, service = "svc") {
	const rule = { ...RULE, ...overrides };
	await saveRule(service, rule);
	const fingerprint = `quiet-${nextId++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", service, "production", fingerprint));
	const input: RecordInput = {
		incident: {
			orgId: "default",
			serviceId: service,
			serviceName: service,
			environment: "production",
			fingerprint,
			title: "TypeError in GET /issues/:id",
		},
		route: "/issues/:id",
		rule,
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
		alarmAt: () => runInDurableObject(stub, (_, state) => state.storage.getAlarm()),
		/** Moves to the next alarm and runs it. */
		wake: async () => {
			const at = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
			vi.setSystemTime(at as number);
			await runDurableObjectAlarm(stub);
		},
	};
}

beforeAll(() => seedService());
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(ahead());
	await notifications.reset();
	await emails.reset();
});
afterEach(async () => {
	vi.useRealTimers();
	await env.DB.prepare("DELETE FROM rules WHERE org_id = 'default'").run();
	await clearServiceConfig(env, "svc");
});

describe("a quiet, open alert", () => {
	it("sends one reminder every 24 hours, and no more", async () => {
		const { stub, record, alarmAt } = await setup();
		await record();
		const opened = seconds();
		expect(await alarmAt()).toBe((opened + DAY * 60) * 1000);

		advance(DAY - 1);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open"]);
		advance(1);
		await runDurableObjectAlarm(stub);
		await runDurableObjectAlarm(stub);
		expect(await transitions()).toEqual(["open", "still_open"]);
		expect((await notifications.sent())[1]).toMatchObject({
			incident: { count: 1, lastSeenAt: opened },
			reminder: { nextInMin: DAY },
		});
		expect(await alarmAt()).toBe((opened + 2 * DAY * 60) * 1000);
	});

	it("counts the day from the acknowledgement, and says who made it", async () => {
		const { stub, record, wake } = await setup();
		await record();
		advance(HOUR);
		await stub.ack("sam@x.test");
		const acked = seconds();
		await runDue(stub);
		await wake();
		expect(seconds()).toBe(acked + DAY * 60);
		expect((await notifications.sent())[1]).toMatchObject({
			transition: "still_open",
			reminder: { acked: { by: "sam@x.test", at: acked } },
		});
	});

	it("sends nothing more once it is resolved", async () => {
		const { stub, record, alarmAt } = await setup();
		await record();
		await stub.resolve("sam@x.test");
		await runDue(stub);
		expect(await alarmAt()).toBeNull();
	});

	it("that resolves itself within a day sends no reminder", async () => {
		const { record, wake, alarmAt } = await setup({ autoResolve: true });
		await record();
		await wake();
		expect(await transitions()).toEqual(["open", "resolved"]);
		expect(await alarmAt()).toBeNull();
	});

	it("is reminded until it resolves itself, and not after", async () => {
		const { record, wake, alarmAt } = await setup({
			autoResolve: true,
			resolveAfterMin: 2 * DAY + HOUR,
		});
		await record();
		const opened = seconds();
		for (let i = 0; i < 2; i++) await wake();
		expect(await transitions()).toEqual(["open", "still_open", "resolved"]);
		expect((await notifications.sent())[1].reminder?.resolvesAt).toBe(
			opened + (2 * DAY + HOUR) * 60
		);
		expect(await alarmAt()).toBeNull();
	});

	it("resolves within a day once its rule resolves automatically again", async () => {
		const { record, wake } = await setup();
		await record();
		await saveRule("svc", { ...RULE, autoResolve: true });
		const opened = seconds();
		await wake();
		expect(seconds()).toBe(opened + DAY * 60);
		expect(await transitions()).toEqual(["open", "resolved"]);
	});
});

async function deliver() {
	const bodies = await notifications.sent();
	await notifications.reset();
	const batch = createMessageBatch(
		"notifications",
		bodies.map((body, i) => ({ id: `q${i}`, timestamp: new Date(), attempts: 1, body }))
	);
	const ctx = createExecutionContext();
	await worker.queue(batch, env);
	await getQueueResult(batch, ctx);
}

describe("more quiet alerts than the hourly limit", () => {
	it("sends the limit, then the rest as one summary", async () => {
		await seedService("busy");
		await seedMember("busy@x.test", { service: "busy" });
		const alerts = await Promise.all(
			Array.from({ length: 5 }, () => setup({ hourlyCap: 2 }, "busy"))
		);
		for (const { record } of alerts) await record();
		await notifications.reset();
		advance(DAY);
		for (const { stub } of alerts) await runDurableObjectAlarm(stub);

		await deliver();
		expect(await emails.sent()).toHaveLength(2);
		advance(HOUR);
		await deliver();
		const sent = await emails.sent();
		expect(sent).toHaveLength(3);
		expect(sent[2].subject).toBe("3 more alerts, over your hourly limit");
	});
});

describe("an alert claimed by a key", () => {
	const agent: ServiceCtx = {
		env,
		orgId: "default",
		actor: keyActor("agent"),
		access: { apps: ["svc"], actions: ["alert.ack"] },
	};
	const claim = async (alertId: string) =>
		expect(await runOperation(alertOperations.ack, agent, { alertId })).toBe(true);
	const claimedBy = { acked: { by: "key:agent" } };

	it("is still reminded when it goes quiet", async () => {
		const { stub, record, wake } = await setup();
		const { incidentId } = await record();
		await claim(incidentId);
		await runDue(stub);

		await wake();

		expect(await transitions()).toEqual(["open", "still_open"]);
		expect((await notifications.sent())[1]).toMatchObject({ reminder: claimedBy });
	});

	it("is still reminded when it keeps failing", async () => {
		const { stub, record } = await setup();
		const { incidentId } = await record();
		await claim(incidentId);
		await runDue(stub);

		advance(DAY);
		await record();

		expect(await transitions()).toEqual(["open", "still_firing"]);
		expect((await notifications.sent())[1]).toMatchObject({ reminder: claimedBy });
	});
});
