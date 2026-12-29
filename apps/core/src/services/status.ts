// Whether Flarebell itself is working, for the banner and the Status page.

import { describeError } from "../notifier/email";
import { BAD_ADDRESS, HELD, unsentSince } from "../notifier/missed";
import { now, type ServiceCtx } from "./context";

// Longer than a burst or one quick retry takes to save.
const BEHIND_AFTER_SEC = 5 * 60;

export interface Status {
	/** Null when the database didn't answer. */
	email: { failingSince: number | null; lastSentAt: number | null; waiting: number } | null;
	/** Null when the queue didn't say. `behindSince` is set once the oldest has waited too long. */
	saving: { waiting: number; behindSince: number | null } | null;
}

export async function readStatus(ctx: ServiceCtx): Promise<Status> {
	const orNull = async <T>(what: string, read: Promise<T>) => {
		try {
			return await read;
		} catch (err) {
			console.error("checking Flarebell's status failed", { what, err: describeError(err) });
			return null;
		}
	};
	const [email, saving] = await Promise.all([
		orNull("email", emailStatus(ctx)),
		orNull("saving", savingStatus(ctx)),
	]);
	return { email, saving };
}

/**
 * Email is failing when an email that is still being retried first failed after the last one that
 * went out. An address that can't receive email doesn't count, nor does an email that reached
 * somebody else.
 */
async function emailStatus({ env, orgId }: ServiceCtx): Promise<NonNullable<Status["email"]>> {
	const row = await env.DB.prepare(
		`WITH last AS (
			SELECT MAX(sent_at) AS at FROM notifications WHERE org_id = ?1 AND status = 'sent'
		), unsent AS (
			SELECT incident_id, message_id, error, COALESCE(failing_since, missed_since, sent_at) AS since
			FROM notifications
			WHERE org_id = ?1 AND missed_since IS NOT NULL AND summary_id IS NULL
			UNION ALL
			SELECT incident_id, message_id, error, COALESCE(failing_since, sent_at)
			FROM notifications
			WHERE org_id = ?1 AND status = 'failed' AND sent_at > ?2
				AND missed_since IS NULL AND summary_id IS NULL
		)
		SELECT (SELECT at FROM last) AS lastSentAt,
			(SELECT COUNT(DISTINCT incident_id) FROM unsent) AS waiting,
			(SELECT MIN(since) FROM unsent u
				WHERE since > COALESCE((SELECT at FROM last), 0)
					AND NOT ${BAD_ADDRESS} AND COALESCE(error, '') != ?3
					AND NOT EXISTS (SELECT 1 FROM notifications n
						WHERE n.org_id = ?1 AND n.message_id = u.message_id AND n.status = 'sent')
			) AS failingSince`
	)
		.bind(orgId, unsentSince().quick, HELD)
		.first<NonNullable<Status["email"]>>();
	return row as NonNullable<typeof row>;
}

async function savingStatus({ env }: ServiceCtx): Promise<NonNullable<Status["saving"]>> {
	const { backlogCount, oldestMessageTimestamp } = await env.ERROR_EVENTS.metrics();
	const oldest = Math.floor(Number(oldestMessageTimestamp ?? 0) / 1000);
	const behind = backlogCount > 0 && oldest > 0 && now() - oldest >= BEHIND_AFTER_SEC;
	return { waiting: backlogCount, behindSince: behind ? oldest : null };
}
