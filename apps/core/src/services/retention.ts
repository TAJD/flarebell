// Deletes old records each night, on the cron runs between 03:00 and 03:59 UTC.

import { DEFAULT_ORG_ID } from "../db/schema";
import type { Env } from "../env";
import { incidentName } from "../incident-types";
import { reportSelf } from "../notifier/self";

const CLEAN_UP_HOUR = 3;
// The runs share the Workers Free limits with the catch-up emails, so each one does a little.
const ALERTS_PER_RUN = 25;
const ROWS_PER_RUN = 1000;
const DAY_SEC = 24 * 60 * 60;
// Longer than from one night to the next, or a lasting problem would seem to stop each day.
const QUIET_SEC = 26 * 60 * 60;
const OVER = `state IN ('resolved', 'expired') AND last_seen_at < ?2
	AND (resolved_at IS NULL OR resolved_at < ?2) AND muted_until IS NULL`;

const SETTINGS = { INCIDENT_RETENTION_DAYS: 180, AUDIT_RETENTION_DAYS: 365 };

interface OldAlert {
	id: string;
	service_id: string;
	environment: string;
	fingerprint: string;
}

function days(env: Env, name: keyof typeof SETTINGS): number {
	const value = String(env[name] ?? "").trim();
	if (value === "") return SETTINGS[name];
	const number = Number(value);
	if (!/^\d+$/.test(value) || number < 30 || number > 3653) {
		throw new Error(
			`${name} is "${value}", not a whole number from 30 to 3653. Nothing is deleted until it is fixed.`
		);
	}
	return number;
}

export async function cleanUp(env: Env, scheduledTime: number): Promise<void> {
	const run = new Date(scheduledTime);
	if (run.getUTCHours() !== CLEAN_UP_HOUR) return;
	const at = Math.floor(scheduledTime / 1000);
	let alertsBefore: number;
	let auditBefore: number;
	try {
		alertsBefore = at - days(env, "INCIDENT_RETENTION_DAYS") * DAY_SEC;
		auditBefore = at - days(env, "AUDIT_RETENTION_DAYS") * DAY_SEC;
	} catch (err) {
		await reportSelf(env, "clean-up", err, QUIET_SEC);
		return;
	}
	try {
		await deleteOld(env, DEFAULT_ORG_ID, alertsBefore, auditBefore);
	} catch (err) {
		await reportSelf(env, "clean-up", err, QUIET_SEC);
	}
}

async function deleteOld(
	env: Env,
	orgId: string,
	alertsBefore: number,
	auditBefore: number
): Promise<void> {
	const { results } = await env.DB.prepare(
		`SELECT id, service_id, environment, fingerprint FROM incidents
		WHERE org_id = ?1 AND ${OVER}
		ORDER BY last_seen_at LIMIT ${ALERTS_PER_RUN}`
	)
		.bind(orgId, alertsBefore)
		.all<OldAlert>();

	const forgotten: string[] = [];
	const failures: unknown[] = [];
	for (const alert of results) {
		const name = incidentName(orgId, alert.service_id, alert.environment, alert.fingerprint);
		try {
			if (await env.INCIDENT.getByName(name).expire(alertsBefore)) forgotten.push(alert.id);
		} catch (err) {
			failures.push(err);
		}
	}

	// The same error can come back after its object agreed, so each delete checks again.
	const ids = JSON.stringify(forgotten);
	const listed = `org_id = ?1 AND id IN (SELECT value FROM json_each(?3)) AND ${OVER}`;
	await env.DB.batch([
		env.DB.prepare(
			`DELETE FROM notifications WHERE org_id = ?1 AND incident_id IN
				(SELECT id FROM incidents WHERE ${listed})`
		).bind(orgId, alertsBefore, ids),
		env.DB.prepare(
			`DELETE FROM incident_history WHERE org_id = ?1 AND incident_id IN
				(SELECT id FROM incidents WHERE ${listed})`
		).bind(orgId, alertsBefore, ids),
		env.DB.prepare(
			`DELETE FROM webhook_deliveries WHERE org_id = ?1 AND incident_id IN
				(SELECT id FROM incidents WHERE ${listed})`
		).bind(orgId, alertsBefore, ids),
		env.DB.prepare(
			`DELETE FROM handoffs WHERE org_id = ?1 AND incident_id IN
				(SELECT id FROM incidents WHERE ${listed})`
		).bind(orgId, alertsBefore, ids),
		env.DB.prepare(`DELETE FROM incidents WHERE ${listed}`).bind(orgId, alertsBefore, ids),
		// Emails about no one alert, such as summaries and tests, unless still waiting to go out.
		env.DB.prepare(
			`DELETE FROM notifications WHERE org_id = ?1 AND id IN (
				SELECT id FROM notifications
				WHERE org_id = ?1 AND incident_id IS NULL AND sent_at < ?2
					AND NOT (summary_id IS NULL AND (status = 'capped' OR missed_since IS NOT NULL))
				LIMIT ${ROWS_PER_RUN})`
		).bind(orgId, alertsBefore),
		// The newest of each app and environment stays, or a quiet app would have nothing to compare
		// its next version with.
		env.DB.prepare(
			`DELETE FROM deployments WHERE org_id = ?1 AND rowid IN (
				SELECT d.rowid FROM deployments d
				WHERE d.org_id = ?1 AND d.first_seen_at < ?2
					AND EXISTS (SELECT 1 FROM deployments n WHERE n.org_id = d.org_id
						AND n.service_id = d.service_id AND n.environment = d.environment
						AND (n.first_seen_at, n.version_id) > (d.first_seen_at, d.version_id))
					AND (d.created_at IS NULL OR EXISTS (SELECT 1 FROM deployments n WHERE n.org_id = d.org_id
						AND n.service_id = d.service_id AND n.environment = d.environment
						AND (n.created_at, n.version_id) > (d.created_at, d.version_id)))
				LIMIT ${ROWS_PER_RUN})`
		).bind(orgId, alertsBefore),
		env.DB.prepare(
			`DELETE FROM audit_log WHERE org_id = ?1 AND id IN
				(SELECT id FROM audit_log WHERE org_id = ?1 AND at < ?2 LIMIT ${ROWS_PER_RUN})`
		).bind(orgId, auditBefore),
	]);

	if (failures.length > 0) {
		throw new Error(`${failures.length} old alerts couldn't be deleted: ${String(failures[0])}`);
	}
}
