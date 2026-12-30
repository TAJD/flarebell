import type { Env } from "../env";
import { createNotifier, describeError } from "./email";
import { type AlertStanding, judged, log } from "./index";
import { BAD_ADDRESS, unsentSince } from "./missed";
import { renderCatchUp } from "./render";

// Keeps a run within the Workers Free limit on subrequests.
const PEOPLE_PER_RUN = 8;
const BAD_ADDRESS_GAP_SEC = 60 * 60;
const BAD_ADDRESS_KEEP_SEC = 24 * 60 * 60;
const MISSED = "missed_since IS NOT NULL AND summary_id IS NULL";
// Releasing a row puts its time back, so it no longer counts as being retried.
const RELEASE = `UPDATE notifications SET status = 'failed', sent_at = COALESCE(missed_since, sent_at),
	missed_since = NULL`;

interface Person {
	orgId: string;
	recipient: string;
}

interface Unsent {
	id: string;
	incident_id: string;
	missed_since: number | null;
}

export async function sendCatchUps(env: Env): Promise<void> {
	const at = Math.floor(Date.now() / 1000);
	const { kept } = unsentSince();
	await env.DB.prepare(
		`${RELEASE} WHERE ${MISSED} AND (missed_since <= ? OR (${BAD_ADDRESS} AND missed_since <= ?))`
	)
		.bind(kept, at - BAD_ADDRESS_KEEP_SEC)
		.run();

	const { results } = await env.DB.prepare(
		`SELECT org_id AS orgId, recipient FROM notifications WHERE ${MISSED}
		GROUP BY org_id, recipient
		HAVING NOT (MAX(${BAD_ADDRESS}) AND MIN(sent_at) > ?)
		ORDER BY MIN(sent_at) LIMIT ${PEOPLE_PER_RUN}`
	)
		.bind(at - BAD_ADDRESS_GAP_SEC)
		.all<Person>();
	for (const person of results) {
		try {
			await catchUp(env, person);
		} catch (err) {
			// The next run is 5 minutes away, so the operator isn't emailed from here.
			console.error("catch-up email failed", { err: describeError(err) });
		}
	}
}

async function catchUp(env: Env, { orgId, recipient }: Person): Promise<void> {
	const at = Math.floor(Date.now() / 1000);
	const { quick, kept } = unsentSince();
	const { results: unsent } = await env.DB.prepare(
		`SELECT id, incident_id, missed_since FROM notifications
		WHERE org_id = ? AND recipient = ? AND summary_id IS NULL AND incident_id IS NOT NULL
			AND (missed_since IS NOT NULL OR (status = 'failed' AND sent_at > ?)
				OR (status = 'capped' AND sent_at > ?))`
	)
		.bind(orgId, recipient, quick, kept)
		.all<Unsent>();
	const { results: alerts } = await env.DB.prepare(
		`SELECT i.id, s.name AS service, i.title, i.environment, i.state,
			COALESCE(i.count_since_open, i.count) AS count, i.last_seen_at, i.resolve_after_min,
			t.name AS team, t.id AS team_id
		FROM incidents i
		JOIN services s ON s.id = i.service_id AND s.org_id = i.org_id
		JOIN team_members m ON m.team_id = s.team_id AND m.org_id = i.org_id
			AND m.email = ? AND m.verified_at IS NOT NULL
		JOIN teams t ON t.id = s.team_id AND t.org_id = i.org_id
		WHERE i.org_id = ? AND i.id IN (SELECT value FROM json_each(?))
			AND COALESCE(i.muted_until <= ?, 1)
		ORDER BY i.last_seen_at DESC`
	)
		.bind(recipient, orgId, JSON.stringify(unsent.map((u) => u.incident_id)), at)
		.all<AlertStanding>();

	const theirs = new Set(alerts.map((a) => a.id));
	const covered = unsent.filter((u) => theirs.has(u.incident_id));
	const gone = unsent.filter((u) => !theirs.has(u.incident_id));
	const ids = (rows: Unsent[]) => JSON.stringify(rows.map((r) => r.id));
	const IN_IDS = "org_id = ? AND id IN (SELECT value FROM json_each(?))";
	if (gone.length > 0) {
		await env.DB.prepare(`${RELEASE} WHERE ${IN_IDS}`).bind(orgId, ids(gone)).run();
	}
	const missed = covered.filter((u) => u.missed_since !== null);
	if (missed.length === 0) return;

	const since = Math.min(...missed.map((u) => u.missed_since as number));
	try {
		await createNotifier(env).send({
			to: recipient,
			...renderCatchUp(judged(alerts, at), since, at, env.PUBLIC_URL),
		});
	} catch (err) {
		await env.DB.prepare(
			`UPDATE notifications SET sent_at = ?, error = ?, failing_since = COALESCE(failing_since, ?)
			WHERE ${IN_IDS}`
		)
			.bind(at, describeError(err), at, orgId, ids(missed))
			.run();
		throw err;
	}
	const messageId = `catchup:${crypto.randomUUID()}`;
	await env.DB.batch([
		env.DB.prepare(`UPDATE notifications SET summary_id = ? WHERE ${IN_IDS}`).bind(
			messageId,
			orgId,
			ids(covered)
		),
		log(env.DB, {
			orgId,
			incidentId: null,
			messageId,
			transition: "catchup",
			recipient,
			status: "sent",
		}),
	]);
}
