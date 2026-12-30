import {
	createMessageBatch,
	env,
	runDurableObjectAlarm,
	runInDurableObject,
} from "cloudflare:test";
import { ErrorEventSchema } from "@flarebell/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { incidentName } from "../src/incident-types";
import worker from "../src/index";
import { DEFAULT_RULE } from "../src/rules-cache";
import { listUnregistered } from "../src/services/activity";
import { deleteService } from "../src/services/services";
import { ahead, emails, notifications, seedMember, seedService } from "./helpers";

const ctx = { env, orgId: "default", actor: "admin@x.test", access: "full" } as const;
let app: string;
let next = 0;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"], now: ahead() });
	app = `removed-${next++}`;
	await seedService(app);
	await seedMember("oncall@example.test", { service: app });
	await env.DB.prepare(
		"INSERT INTO webhooks (id, org_id, team_id, name, url, secret, created_at) VALUES (?, 'default', ?, 'Chat', 'https://hooks.example.test/x', 'whsec_c2VjcmV0', 1)"
	)
		.bind(`hook-${app}`, `team-${app}`)
		.run();
	await notifications.reset();
	await emails.reset();
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

const openAlert = async () => {
	const stub = env.INCIDENT.getByName(incidentName("default", app, "production", "fp"));
	await stub.record({
		incident: {
			orgId: "default",
			serviceId: app,
			serviceName: app,
			environment: "production",
			fingerprint: "fp",
			title: "TypeError in GET /orders/:id",
		},
		rule: { ...DEFAULT_RULE, count: 1 },
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
	});
	return stub;
};

const deliver = async () => {
	const sent = await notifications.sent();
	const messages = sent.map((body, i) => ({
		id: `m${i}`,
		timestamp: new Date(),
		attempts: 1,
		body,
	}));
	await worker.queue(createMessageBatch("notifications", messages), env);
	return sent;
};

it("sends no email that was already queued when the app was removed", async () => {
	await openAlert();
	await deleteService(ctx, { serviceId: app });
	expect((await deliver()).map(({ transition }) => transition)).toEqual(["open"]);
	expect(await emails.sent()).toEqual([]);
});

it("sends no reminder, end or webhook for an alert that was open, and forgets it", async () => {
	const fetched = vi.spyOn(globalThis, "fetch").mockResolvedValue(new Response("ok"));
	const stub = await openAlert();
	await notifications.reset();
	await deleteService(ctx, { serviceId: app });
	for (let day = 0; day < 3; day++) {
		vi.setSystemTime(Date.now() + 86_400_000);
		await runDurableObjectAlarm(stub);
		await deliver();
	}
	expect(await emails.sent()).toEqual([]);
	expect(fetched).not.toHaveBeenCalled();
	expect(await runInDurableObject(stub, (_, state) => state.storage.getAlarm())).toBeNull();
	expect(await stub.numbers()).toBeUndefined();
});

it("is listed as not connected if it keeps reporting", async () => {
	await deleteService(ctx, { serviceId: app });
	const body = ErrorEventSchema.parse({
		service: app,
		method: "GET",
		status: 500,
		route: "/orders/:id",
		error: { name: "TypeError", message: "boom", stack: "" },
	});
	const messages = [{ id: "m0", timestamp: new Date(), attempts: 1, body }];
	await worker.queue(createMessageBatch("error-events", messages), env);
	expect(await listUnregistered(ctx)).toMatchObject([{ name: app, dropped: 1 }]);
	expect(await emails.sent()).toEqual([]);
});
