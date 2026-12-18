import { env } from "cloudflare:test";
import type { NotificationMessage } from "../src/incident-types";

interface Recorder<T> {
	sent(): Promise<T[]>;
	fail(on: boolean): Promise<void>;
	reset(): Promise<void>;
}

export const notifications = env.NOTIFICATIONS as unknown as Recorder<NotificationMessage>;

export async function seedService(id = "svc", org = "default"): Promise<void> {
	await env.DB.batch([
		env.DB.prepare("INSERT INTO teams VALUES (?, ?, ?, 1, 1)").bind(
			`team-${id}`,
			org,
			`team-${id}`
		),
		env.DB.prepare(
			"INSERT INTO services (id, org_id, team_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)"
		).bind(id, org, `team-${id}`, id),
	]);
}
