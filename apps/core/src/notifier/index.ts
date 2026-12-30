import { retryDelaySec } from "../backoff";
import type { Env } from "../env";
import type { NotificationMessage, QueuedNotification, SummaryMessage } from "../incident-types";
import { NAMES_SHOWN, nameList } from "../name-list";
import { failingNow } from "../services/incidents";
import { createNotifier, describeError, EmailFailure } from "./email";
import { HELD, isWaiting, markMissed } from "./missed";
import {
	type CappedAlert,
	renderAdded,
	renderAlert,
	renderNobody,
	renderOpenAlerts,
	renderSummary,
	type Team,
} from "./render";
import { emailOperator, reportSelf } from "./self";

const HOUR_SEC = 3600;
// The attempt from which an email that still fails is left for the catch-up.
const MISSED_ATTEMPT = 6;

export interface LogEntry {
	orgId: string;
	incidentId: string | null;
	messageId: string;
	transition: string;
	recipient: string;
	status: "sent" | "failed" | "capped";
	error?: string;
}

const now = () => Math.floor(Date.now() / 1000);

export type AlertStanding = Omit<CappedAlert, "failing"> & { resolve_after_min: number | null };

export const judged = (rows: AlertStanding[], at: number): CappedAlert[] =>
	rows.map((row) => ({ ...row, failing: failingNow(row, at) }));

export async function consumeNotifications(
	batch: MessageBatch<QueuedNotification>,
	env: Env
): Promise<void> {
	for (const message of batch.messages) {
		try {
			if (message.body.transition === "summary") {
				await sendSummary(env, message.body, message.attempts);
			} else await sendAlert(env, message.body, message.attempts);
			message.ack();
		} catch (err) {
			await reportSelf(env, "notifier", err);
			message.retry({ delaySeconds: retryDelaySec(message.attempts) });
		}
	}
}

async function sendAlert(env: Env, message: NotificationMessage, attempts: number): Promise<void> {
	const { orgId, serviceId, id: incidentId } = message.incident;
	// Queued, or being retried, when it was muted.
	const muted = await env.DB.prepare(
		"SELECT 1 FROM incidents WHERE org_id = ? AND id = ? AND muted_until > ?"
	)
		.bind(orgId, incidentId, now())
		.first();
	if (muted) return;
	const { team, recipients } = await alertedTeam(env.DB, orgId, serviceId);
	if (!team) {
		if (message.transition !== "resolved") await reportNobody(env, message);
		return;
	}
	const notifier = createNotifier(env);
	const content = renderAlert(message, team, env.PUBLIC_URL);
	const handled = await alreadyHandled(env.DB, orgId, message.id);
	const failures: string[] = [];
	let Failure: new (message: string) => Error = Error;
	for (const to of recipients.filter((r) => !handled.has(r))) {
		const entry = {
			orgId,
			incidentId,
			messageId: message.id,
			transition: message.transition,
			recipient: to,
		};
		if (await isWaiting(env.DB, orgId, to, incidentId, message.id)) {
			await env.DB.batch([
				log(env.DB, { ...entry, status: "failed", error: HELD }),
				markMissed(env.DB, orgId, message.id, message.at, to),
			]);
			continue;
		}
		if (await capReached(env, orgId, to, message.hourlyCap)) {
			await log(env.DB, { ...entry, status: "capped" }).run();
			continue;
		}
		try {
			await notifier.send({ to, ...content, conversation: incidentId });
		} catch (err) {
			const error = describeError(err);
			failures.push(error);
			if (err instanceof EmailFailure) Failure = EmailFailure;
			await log(env.DB, { ...entry, status: "failed", error }).run();
			continue;
		}
		await log(env.DB, { ...entry, status: "sent" }).run();
	}
	if (failures.length === 0) return;
	const failed = `${failures.length} of ${recipients.length} emails failed: ${failures[0]}`;
	if (attempts < MISSED_ATTEMPT) throw new Failure(failed);
	await markMissed(env.DB, orgId, message.id, message.at).run();
	await reportSelf(env, "notifier", new Failure(`${failed}. They will go in a catch-up email.`));
}

async function reportNobody(env: Env, message: NotificationMessage): Promise<void> {
	const { orgId, serviceId, serviceName } = message.incident;
	console.warn("an alert reached nobody", { serviceName });
	const team = await env.DB.prepare(
		`SELECT t.name AS team,
			(SELECT COUNT(*) FROM team_members m WHERE m.org_id = s.org_id AND m.team_id = s.team_id) AS members,
			EXISTS (SELECT 1 FROM webhooks w WHERE w.org_id = s.org_id AND w.team_id = s.team_id) AS hooked
		FROM services s JOIN teams t ON t.org_id = s.org_id AND t.id = s.team_id
		WHERE s.org_id = ? AND s.id = ?`
	)
		.bind(orgId, serviceId)
		.first<{ team: string; members: number; hooked: number }>();
	// A team with a webhook has someone to tell.
	if (!team || team.hooked) return;
	await emailOperator(env, `nobody:${serviceId}`, renderNobody(message, team, env.PUBLIC_URL));
}

/** There is no team here if nobody on it has confirmed. */
async function alertedTeam(
	db: D1Database,
	orgId: string,
	serviceId: string
): Promise<{ team?: Team; recipients: string[] }> {
	const { results } = await db
		.prepare(
			`SELECT m.email, t.id, t.name FROM team_members m
			JOIN teams t ON t.id = m.team_id AND t.org_id = m.org_id
			JOIN services s ON s.team_id = m.team_id AND s.org_id = m.org_id
			WHERE s.org_id = ? AND s.id = ? AND m.verified_at IS NOT NULL
			ORDER BY m.email`
		)
		.bind(orgId, serviceId)
		.all<Team & { email: string }>();
	return { team: results[0], recipients: results.map((r) => r.email) };
}

async function alreadyHandled(
	db: D1Database,
	orgId: string,
	messageId: string
): Promise<Set<string>> {
	const { results } = await db
		.prepare(
			`SELECT recipient FROM notifications
			WHERE org_id = ? AND message_id = ?
				AND (status IN ('sent', 'capped') OR missed_since IS NOT NULL OR summary_id IS NOT NULL)`
		)
		.bind(orgId, messageId)
		.all<{ recipient: string }>();
	return new Set(results.map((r) => r.recipient));
}

async function capReached(
	env: Env,
	orgId: string,
	recipient: string,
	cap: number
): Promise<boolean> {
	const at = now();
	const waiting = await env.DB.prepare(
		`SELECT 1 FROM notifications
		WHERE org_id = ? AND recipient = ? AND sent_at > ? AND status = 'capped' AND summary_id IS NULL
		LIMIT 1`
	)
		.bind(orgId, recipient, at - HOUR_SEC)
		.first();
	if (waiting) return true;

	const blocking = await env.DB.prepare(
		`SELECT sent_at FROM notifications
		WHERE org_id = ? AND recipient = ? AND sent_at > ? AND status = 'sent'
			AND transition != 'test'
		ORDER BY sent_at DESC LIMIT 1 OFFSET ?`
	)
		.bind(orgId, recipient, at - HOUR_SEC, cap - 1)
		.first<{ sent_at: number }>();
	if (!blocking) return false;

	await env.NOTIFICATIONS.send(
		{ id: crypto.randomUUID(), transition: "summary", orgId, recipient },
		{ delaySeconds: blocking.sent_at + HOUR_SEC - at }
	);
	return true;
}

async function sendSummary(
	env: Env,
	{ id, orgId, recipient }: SummaryMessage,
	attempts: number
): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT i.id, s.name AS service, i.title, i.environment, i.state,
			COALESCE(i.count_since_open, i.count) AS count, i.last_seen_at, i.resolve_after_min,
			t.name AS team, t.id AS team_id
		FROM notifications n
		JOIN incidents i ON i.id = n.incident_id AND i.org_id = n.org_id
		JOIN services s ON s.id = i.service_id AND s.org_id = n.org_id
		JOIN team_members m ON m.team_id = s.team_id AND m.org_id = n.org_id
			AND m.email = n.recipient AND m.verified_at IS NOT NULL
		JOIN teams t ON t.id = s.team_id AND t.org_id = n.org_id
		WHERE n.org_id = ? AND n.recipient = ? AND n.status = 'capped' AND n.summary_id IS NULL
			AND COALESCE(i.muted_until <= ?, 1)
		GROUP BY i.id
		ORDER BY MIN(n.sent_at)`
	)
		.bind(orgId, recipient, now())
		.all<AlertStanding>();
	if (results.length === 0) return;

	try {
		await createNotifier(env).send({
			to: recipient,
			...renderSummary(judged(results, now()), env.PUBLIC_URL),
		});
	} catch (err) {
		if (attempts < MISSED_ATTEMPT) throw err;
		await env.DB.prepare(
			`UPDATE notifications SET missed_since = sent_at
			WHERE org_id = ? AND recipient = ? AND status = 'capped' AND summary_id IS NULL
				AND missed_since IS NULL`
		)
			.bind(orgId, recipient)
			.run();
		await reportSelf(env, "notifier", err);
		return;
	}
	await env.DB.batch([
		env.DB.prepare(
			`UPDATE notifications SET summary_id = ?
			WHERE org_id = ? AND recipient = ? AND status = 'capped' AND summary_id IS NULL`
		).bind(id, orgId, recipient),
		log(env.DB, {
			orgId,
			incidentId: null,
			messageId: id,
			transition: "summary",
			recipient,
			status: "sent",
		}),
	]);
}

async function openAlertsFor(env: Env, orgId: string, memberIds: string[]) {
	const { results } = await env.DB.prepare(
		`SELECT i.id, s.name AS service, i.title, i.environment, i.state,
			COALESCE(i.count_since_open, i.count) AS count, i.last_seen_at, i.resolve_after_min,
			m.email, t.name AS team, t.id AS team_id
		FROM team_members m
		JOIN teams t ON t.org_id = m.org_id AND t.id = m.team_id
		JOIN services s ON s.org_id = m.org_id AND s.team_id = m.team_id
		JOIN incidents i ON i.org_id = m.org_id AND i.service_id = s.id
		WHERE m.org_id = ? AND m.id IN (SELECT value FROM json_each(?))
			AND i.state IN ('open', 'acked', 'regressed')
			AND i.environment IN (SELECT value FROM json_each(s.alert_environments_json))
			AND COALESCE(i.muted_until <= ?, 1)
		ORDER BY i.last_seen_at DESC`
	)
		.bind(orgId, JSON.stringify(memberIds), now())
		.all<AlertStanding & { email: string }>();
	return results;
}

const logJoined = (env: Env, orgId: string, memberId: string, recipient: string) =>
	log(env.DB, {
		orgId,
		incidentId: null,
		messageId: `joined:${memberId}`,
		transition: "joined",
		recipient,
		status: "sent",
	}).run();

/** For someone who has just confirmed, which can be for several teams at once. */
export async function sendOpenAlerts(env: Env, orgId: string, memberIds: string[]): Promise<void> {
	const open = await openAlertsFor(env, orgId, memberIds);
	if (open.length === 0) return;
	const [{ email }] = open;
	await createNotifier(env).send({
		to: email,
		...renderOpenAlerts(judged(open, now()), env.PUBLIC_URL),
	});
	await logJoined(env, orgId, memberIds[0], email);
}

/** For someone who doesn't have to confirm, because they did for another team. */
export async function sendAdded(
	env: Env,
	orgId: string,
	{ memberId, email, team }: { memberId: string; email: string; team: Team }
): Promise<void> {
	const { results: apps } = await env.DB.prepare(
		`SELECT s.name, COUNT(*) OVER () AS total FROM services s
		JOIN team_members m ON m.org_id = s.org_id AND m.team_id = s.team_id
		WHERE m.org_id = ? AND m.id = ? ORDER BY s.name LIMIT ${NAMES_SHOWN}`
	)
		.bind(orgId, memberId)
		.all<{ name: string; total: number }>();
	const names = nameList(
		apps.map(({ name }) => name),
		apps[0]?.total
	);
	const open = judged(await openAlertsFor(env, orgId, [memberId]), now());
	await createNotifier(env).send({
		to: email,
		...renderAdded(team, names, open, env.PUBLIC_URL),
	});
	await logJoined(env, orgId, memberId, email);
}

export function log(db: D1Database, entry: LogEntry): D1PreparedStatement {
	return db
		.prepare(
			`INSERT INTO notifications
				(id, org_id, incident_id, message_id, recipient, transition, status, error, sent_at,
					failing_since)
			VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, CASE WHEN ?7 = 'failed' THEN ?9 END)
			ON CONFLICT (org_id, message_id, recipient) DO UPDATE SET
				status = excluded.status, error = excluded.error, sent_at = excluded.sent_at,
				failing_since = COALESCE(failing_since, excluded.failing_since)`
		)
		.bind(
			crypto.randomUUID(),
			entry.orgId,
			entry.incidentId,
			entry.messageId,
			entry.recipient,
			entry.transition,
			entry.status,
			entry.error ?? null,
			now()
		);
}
