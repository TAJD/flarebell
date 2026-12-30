import type { Env } from "../env";
import { now, type ServiceCtx } from "./context";

const HEARD_REFRESH_SEC = 300;
const UNREGISTERED_KEEP_SEC = 7 * 24 * 3600;
const UNREGISTERED_MAX = 50;
const NAME_MAX = 100;

export async function markHeard(env: Env, orgId: string, serviceId: string): Promise<void> {
	try {
		const at = now();
		await env.DB.prepare(
			`UPDATE services SET last_heard_at = ?1
			WHERE org_id = ?2 AND id = ?3 AND (last_heard_at IS NULL OR last_heard_at < ?1 - ?4)`
		)
			.bind(at, orgId, serviceId, HEARD_REFRESH_SEC)
			.run();
	} catch (err) {
		console.error("recording when an app was last heard from failed", { err: String(err) });
	}
}

/** Gives the app's first alert to this error unless another has it. Returns the one that does. */
export async function claimFirstAlert(
	env: Env,
	orgId: string,
	serviceId: string,
	error: string
): Promise<string | null> {
	try {
		const [, { results }] = await env.DB.batch<{ first_alert: string | null }>([
			env.DB.prepare(
				"UPDATE services SET first_alert = ? WHERE org_id = ? AND id = ? AND first_alert IS NULL"
			).bind(error, orgId, serviceId),
			env.DB.prepare("SELECT first_alert FROM services WHERE org_id = ? AND id = ?").bind(
				orgId,
				serviceId
			),
		]);
		return results[0]?.first_alert ?? null;
	} catch (err) {
		console.error("reading an app's first alert failed", { err: String(err) });
		return null;
	}
}

export async function noteUnregistered(
	env: Env,
	orgId: string,
	dropped: Map<string, number>
): Promise<void> {
	const names = [...dropped].filter(([name]) => name.length <= NAME_MAX);
	if (names.length === 0) return;
	try {
		const at = now();
		await env.DB.batch([
			env.DB.prepare(
				"DELETE FROM unregistered_services WHERE org_id = ? AND last_seen_at < ?"
			).bind(orgId, at - UNREGISTERED_KEEP_SEC),
			...names.map(([name, count]) =>
				env.DB.prepare(
					`INSERT INTO unregistered_services (org_id, name, last_seen_at, dropped)
					SELECT ?1, ?2, ?3, ?4
					WHERE EXISTS (SELECT 1 FROM unregistered_services WHERE org_id = ?1 AND name = ?2)
						OR (SELECT COUNT(*) FROM unregistered_services WHERE org_id = ?1) < ?5
					ON CONFLICT (org_id, name) DO UPDATE SET
						last_seen_at = excluded.last_seen_at,
						dropped = unregistered_services.dropped + excluded.dropped`
				).bind(orgId, name, at, count, UNREGISTERED_MAX)
			),
		]);
	} catch (err) {
		console.error("recording an unregistered app failed", { err: String(err) });
	}
}

export interface UnregisteredRow {
	name: string;
	lastSeenAt: number;
	dropped: number;
}

export async function listUnregistered({ env, orgId }: ServiceCtx): Promise<UnregisteredRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT u.name, MAX(u.last_seen_at) AS lastSeenAt, SUM(u.dropped) AS dropped
		FROM unregistered_services u
		WHERE u.org_id = ? AND u.last_seen_at >= ?
			AND NOT EXISTS (SELECT 1 FROM services s WHERE s.org_id = u.org_id
				AND s.name = u.name COLLATE NOCASE)
		GROUP BY u.name COLLATE NOCASE
		ORDER BY lastSeenAt DESC, u.name`
	)
		.bind(orgId, now() - UNREGISTERED_KEEP_SEC)
		.all<UnregisteredRow>();
	return results;
}
