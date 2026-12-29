const QUICK_RETRY_SEC = 10 * 60;
export const KEEP_MISSED_SEC = 7 * 24 * 60 * 60;
/** The error of an email that wasn't tried, because an earlier one about its alert is waiting. */
export const HELD = "held for the catch-up email";
export const BAD_ADDRESS = `(COALESCE(error, '') LIKE 'E_RECIPIENT%' OR COALESCE(error, '') LIKE 'E_DELIVERY_FAILED%')`;

const now = () => Math.floor(Date.now() / 1000);

/** Whether an earlier email about this alert is still on its way to this person. */
export async function isWaiting(
	db: D1Database,
	orgId: string,
	recipient: string,
	incidentId: string,
	messageId: string
): Promise<boolean> {
	const at = now();
	const row = await db
		.prepare(
			`SELECT 1 FROM notifications
			WHERE org_id = ? AND incident_id = ? AND recipient = ? AND message_id != ?
				AND summary_id IS NULL
				AND (missed_since > ? OR (status = 'failed' AND missed_since IS NULL AND sent_at > ?))
			LIMIT 1`
		)
		.bind(orgId, incidentId, recipient, messageId, at - KEEP_MISSED_SEC, at - QUICK_RETRY_SEC)
		.first();
	return row !== null;
}

export const unsentSince = () => ({
	quick: now() - QUICK_RETRY_SEC,
	kept: now() - KEEP_MISSED_SEC,
});

export function markMissed(
	db: D1Database,
	orgId: string,
	messageId: string,
	since: number,
	recipient: string | null = null
): D1PreparedStatement {
	return db
		.prepare(
			`UPDATE notifications SET missed_since = ?1
			WHERE org_id = ?2 AND message_id = ?3 AND (?4 IS NULL OR recipient = ?4)
				AND status = 'failed' AND missed_since IS NULL`
		)
		.bind(since, orgId, messageId, recipient);
}
