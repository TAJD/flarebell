import { env, runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import type { ErrorInfo } from "@flarebell/shared";
import type { Incident } from "../src/incident";
import {
	incidentName,
	type NotificationMessage,
	type QueuedEvent,
	type Version,
} from "../src/incident-types";
import type { Email } from "../src/notifier/email";
import { DEFAULT_RULE } from "../src/rules-cache";

interface Recorder<T> {
	sent(): Promise<T[]>;
	fail(on: boolean): Promise<void>;
	reset(): Promise<void>;
}

export const errorEvents = env.ERROR_EVENTS as unknown as Recorder<QueuedEvent>;
export const notifications = env.NOTIFICATIONS as unknown as Recorder<NotificationMessage>;
export const emails = env.EMAIL as unknown as Recorder<
	Email & { from: { name: string; email: string }; headers: Record<string, string> }
>;

/**
 * A time for a faked clock, a day ahead of the real one, so that no alarm set by it runs by itself.
 * A webhook event makes an alarm due at once, which would otherwise run while a test is looking.
 */
export const ahead = () => Date.now() + 86_400_000;

/** The given UTC hour tomorrow, in seconds: a time of day for a faked clock that is still to come. */
export const tomorrowAt = (hour: number) =>
	(Math.floor(Date.now() / 86_400_000) + 1) * 86_400 + hour * 3600;

/** Runs the alarm that a change to an alert leaves due at once, if there is one. */
export async function runDue(stub: DurableObjectStub<Incident>): Promise<void> {
	const at = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
	if (at !== null && at <= Date.now()) await runDurableObjectAlarm(stub);
}

export const problems = env.TOKEN_REPLAY.getByName("flarebell:problems");

/** Forgets Flarebell's own open problems, which outlast a test. */
export const forgetProblems = () =>
	runInDurableObject(problems, async (_, { storage }) => {
		storage.sql.exec("DROP TABLE IF EXISTS problems");
		await storage.deleteAlarm();
	});

/** An app that has reported errors before, so its next one gets no alert just for being the first. */
export async function seedService(id = "svc", org = "default"): Promise<void> {
	await env.DB.batch([
		env.DB.prepare("INSERT INTO teams VALUES (?, ?, ?, 1, 1)").bind(
			`team-${id}`,
			org,
			`team-${id}`
		),
		env.DB.prepare(
			"INSERT INTO services (id, org_id, team_id, name, created_at, updated_at, first_alert) VALUES (?, ?, ?, ?, 1, 1, 'before')"
		).bind(id, org, `team-${id}`, id),
	]);
}

export async function seedMember(
	email: string,
	{ service = "svc", org = "default", verified = true } = {}
): Promise<void> {
	await env.DB.prepare(
		"INSERT INTO team_members (id, org_id, team_id, email, verified_at, created_at) VALUES (?, ?, ?, ?, ?, 1)"
	)
		.bind(crypto.randomUUID(), org, `team-${service}`, email, verified ? 1 : null)
		.run();
}

let nextAlert = 0;

/** An open alert, made as ingest makes one. */
export async function seedAlert(
	app = "app-a",
	error?: ErrorInfo,
	version?: Version
): Promise<string> {
	const fingerprint = `fp-${nextAlert++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", app, "production", fingerprint));
	const { incidentId } = await stub.record({
		incident: {
			orgId: "default",
			serviceId: app,
			serviceName: app,
			environment: "production",
			fingerprint,
			appFingerprint: `theirs-${fingerprint}`,
			title: "TypeError in GET /orders/:id",
		},
		rule: { ...DEFAULT_RULE, count: 1 },
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000), error, version }],
	});
	await runDue(stub);
	return incidentId;
}
