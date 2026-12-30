import type { ErrorEvent, ErrorKind } from "@flarebell/shared";
import { z } from "zod";
import type { IncidentHistoryRow, IncidentRow, IncidentState } from "../db/schema";
import { incidentName, type NewInVersion } from "../incident-types";
import { DEFAULT_RULE } from "../rules-cache";
import { appsOf, now, type ServiceCtx } from "./context";
import { NotFoundError } from "./errors";

export const IncidentId = z.strictObject({ incidentId: z.string() });

export const markOf = ({ new_in_version }: { new_in_version: string | null }) =>
	new_in_version === null ? null : (JSON.parse(new_in_version) as NewInVersion);

export async function getIncident(ctx: ServiceCtx, { incidentId }: z.output<typeof IncidentId>) {
	const { env, orgId } = ctx;
	const row = await env.DB.prepare(
		`SELECT * FROM incidents WHERE org_id = ?1 AND id = ?2
			AND (?3 IS NULL OR service_id IN (SELECT value FROM json_each(?3)))`
	)
		.bind(orgId, incidentId, appsOf(ctx))
		.first<IncidentRow>();
	if (!row) throw new NotFoundError("Incident not found");
	const sample = row.sample_r2_key ? await env.SAMPLES.get(row.sample_r2_key) : null;
	return {
		id: row.id,
		serviceId: row.service_id,
		environment: row.environment,
		title: row.title,
		state: row.state,
		count: row.count,
		firstSeenAt: row.first_seen_at,
		lastSeenAt: row.last_seen_at,
		firstSeenVersion: row.first_seen_version,
		newInVersion: markOf(row),
		sample: sample ? await sample.json<ErrorEvent>() : null,
	};
}

const ALERT_LIMIT = 50;
const EMAIL_LIMIT = 100;
const ACTIVITY_LIMIT = 50;
const MOMENT_LIMIT = 50;
const NOTE_LIMIT = 100;
const DELIVERY_LIMIT = 100;
// Whether the incident's environment sends email, and whether anyone on the team can get it.
const REACH = `EXISTS (SELECT 1 FROM json_each(s.alert_environments_json) WHERE value = i.environment) AS sends,
	EXISTS (SELECT 1 FROM team_members m
		WHERE m.org_id = s.org_id AND m.team_id = s.team_id AND m.verified_at IS NOT NULL) AS confirmed,
	EXISTS (SELECT 1 FROM webhooks w WHERE w.org_id = s.org_id AND w.team_id = s.team_id) AS hooked`;

export interface AlertRow {
	id: string;
	title: string;
	state: IncidentState;
	environment: string;
	service: string;
	count: number;
	first_seen_at: number;
	last_seen_at: number;
	resolved_at: number | null;
	resolved_by: string | null;
	error_message: string | null;
	resolve_after_min: number | null;
	muted_until: number | null;
	/** JSON. */
	new_in_version: string | null;
	service_id: string;
	fingerprint: string;
	app_fingerprint: string | null;
	error_kind: ErrorKind | null;
	/** Null for an alert not saved since before these were kept. */
	opened_at: number | null;
	error_name: string | null;
	first_seen_version: string | null;
	/** Whether the app lets error messages leave Flarebell. */
	share_messages: number;
	/** Who last acknowledged it, as the audit log has it. */
	acked_by: string | null;
	emails: number;
	sends: number;
	confirmed: number;
	/** Whether the team has a webhook. */
	hooked: number;
}

export interface AlertDelivery {
	message_id: string;
	type: string;
	webhook_name: string;
	status: "delivered" | "retrying" | "failed";
	error: string | null;
	at: number;
}

export interface AlertEmail {
	message_id: string;
	transition: string;
	recipient: string;
	status: "sent" | "failed" | "capped";
	error: string | null;
	sent_at: number;
	missed_since: number | null;
	summary_id: string | null;
}

export type AlertMoment = Pick<IncidentHistoryRow, "id" | "at"> & {
	kind: Exclude<IncidentHistoryRow["kind"], "note">;
};

export interface AlertNote {
	actor: string;
	body: string;
	at: number;
}

export interface AlertActivity {
	actor: string;
	action:
		| "incident.ack"
		| "incident.resolve"
		| "incident.undo_resolve"
		| "incident.mute"
		| "incident.unmute"
		| "incident.send_to_agent";
	at: number;
}

export async function listServiceOptions(ctx: ServiceCtx) {
	const { env, orgId } = ctx;
	const { results } = await env.DB.prepare(
		`SELECT id, name FROM services WHERE org_id = ?1
			AND (?2 IS NULL OR id IN (SELECT value FROM json_each(?2)))
		ORDER BY name`
	)
		.bind(orgId, appsOf(ctx))
		.all<{ id: string; name: string }>();
	return results;
}

/** The tabs of the alerts page. Every listed alert is in exactly one. */
export const ALERT_TABS = [
	{ id: "review", label: "To review", states: ["open", "regressed"] },
	{ id: "acked", label: "Acknowledged", states: ["acked"] },
	{ id: "resolved", label: "Resolved", states: ["resolved"] },
	// Whatever their state, and in no other tab.
	{ id: "muted", label: "Muted", states: ["open", "regressed", "acked", "resolved"] },
] as const satisfies readonly { id: string; label: string; states: readonly IncidentState[] }[];

export type AlertTab = (typeof ALERT_TABS)[number]["id"];

export const isMuted = (alert: Pick<AlertRow, "muted_until">, at: number) =>
	alert.muted_until !== null && alert.muted_until > at;

export function tabOf(state: IncidentState, muted = false): AlertTab {
	if (muted) return "muted";
	const found = ALERT_TABS.find((tab) => (tab.states as readonly IncidentState[]).includes(state));
	return found?.id ?? "review";
}

// The stored last seen times can be this far behind, so a shorter resolve time can't be judged.
const LIST_LAG_MIN = 10;

export function failingNow(
	alert: Pick<AlertRow, "state" | "last_seen_at" | "resolve_after_min">,
	now: number
): boolean {
	const within = Math.max(alert.resolve_after_min ?? DEFAULT_RULE.resolveAfterMin, LIST_LAG_MIN);
	return alert.state !== "resolved" && now - alert.last_seen_at < within * 60;
}

/** The latest error that hasn't sent an alert, for one app or all of them. */
export const latestQuiet = ({ env, orgId }: ServiceCtx, serviceId: string | null) =>
	env.DB.prepare(
		`SELECT i.last_seen_at AS at, i.environment, s.id AS serviceId, s.name AS service
		FROM incidents i JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
		WHERE i.org_id = ?1 AND i.state = 'observing' AND (?2 IS NULL OR i.service_id = ?2)
		ORDER BY i.last_seen_at DESC LIMIT 1`
	)
		.bind(orgId, serviceId)
		.first<{ at: number; environment: string; serviceId: string; service: string }>();

// What the API gives of an alert beside what the pages show.
const SHARED = `i.service_id, i.fingerprint, i.app_fingerprint, i.error_kind, i.opened_at, i.error_name,
	i.error_message, i.first_seen_version, s.share_messages,
	(SELECT a.actor FROM audit_log a
		WHERE a.org_id = i.org_id AND a.target = i.id AND a.action = 'incident.ack'
		ORDER BY a.at DESC, a.rowid DESC LIMIT 1) AS acked_by`;

const sqlList = (states: readonly IncidentState[]) => `(${states.map((s) => `'${s}'`).join(", ")})`;

export async function listAlerts(
	ctx: ServiceCtx,
	serviceId: string | null,
	tab: AlertTab,
	errorKind: ErrorKind | null
) {
	const { env, orgId } = ctx;
	const apps = appsOf(ctx);
	const listed = sqlList(ALERT_TABS.flatMap((t) => t.states));
	const at = now();
	// Judged by the time, so that a mute that has just run out counts before the row is saved again.
	const muted = "COALESCE(i.muted_until > ?4, 0)";
	const [rows, byState, otherKinds] = await env.DB.batch([
		env.DB.prepare(
			`SELECT i.id, i.title, i.state, i.environment, s.name AS service,
				COALESCE(i.count_since_open, i.count) AS count, i.first_seen_at, i.last_seen_at,
				i.resolved_at, i.resolved_by, i.resolve_after_min, i.muted_until,
				i.new_in_version, ${REACH}, ${SHARED},
				(SELECT d.tag FROM deployments d
					WHERE d.org_id = i.org_id AND d.service_id = i.service_id
						AND d.environment = i.environment AND d.version_id = i.first_seen_version) AS version_tag,
				(SELECT COUNT(*) FROM notifications n
					WHERE n.org_id = i.org_id AND n.incident_id = i.id
						AND (n.status = 'sent' OR n.summary_id NOT LIKE 'muted:%')) AS emails
			FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ?1 AND i.state IN ${sqlList(ALERT_TABS.find((t) => t.id === tab)?.states ?? [])}
				AND ${muted} = ${Number(tab === "muted")}
				AND (?2 IS NULL OR i.service_id = ?2)
				AND (?3 IS NULL OR COALESCE(i.error_kind, 'request') = ?3)
				AND (?5 IS NULL OR i.service_id IN (SELECT value FROM json_each(?5)))
			ORDER BY i.last_seen_at DESC
			LIMIT ${ALERT_LIMIT}`
		).bind(orgId, serviceId, errorKind, at, apps),
		env.DB.prepare(
			`SELECT i.state, ${muted} AS muted, COUNT(*) AS total FROM incidents i
			WHERE i.org_id = ?1 AND i.state IN ${listed}
				AND (?2 IS NULL OR i.service_id = ?2)
				AND (?3 IS NULL OR COALESCE(i.error_kind, 'request') = ?3)
				AND (?5 IS NULL OR i.service_id IN (SELECT value FROM json_each(?5)))
			GROUP BY 1, 2`
		).bind(orgId, serviceId, errorKind, at, apps),
		env.DB.prepare(
			`SELECT 1 FROM incidents
			WHERE org_id = ?1 AND state IN ${listed} AND (?2 IS NULL OR service_id = ?2)
				AND error_kind IS NOT NULL
				AND (?3 IS NULL OR service_id IN (SELECT value FROM json_each(?3)))
			LIMIT 1`
		).bind(orgId, serviceId, apps),
	]);
	const counts: Record<AlertTab, number> = { review: 0, acked: 0, resolved: 0, muted: 0 };
	type Counted = { state: IncidentState; muted: number; total: number };
	for (const { state, muted, total } of byState.results as Counted[]) {
		counts[tabOf(state, muted === 1)] += total;
	}
	return {
		rows: rows.results as unknown as (AlertRow & { version_tag: string | null })[],
		counts,
		/** Whether any of the app's alerts is for something other than a web request. */
		otherKinds: otherKinds.results.length > 0,
	};
}

/** The alert's title, if it is acknowledged, resolved or muted now, whichever is asked. */
export async function alertTitle(ctx: ServiceCtx, id: string, is: "acked" | "resolved" | "muted") {
	const { env, orgId } = ctx;
	const [condition, value] = is === "muted" ? ["muted_until > ?3", now()] : ["state = ?3", is];
	return env.DB.prepare(
		`SELECT title FROM incidents WHERE org_id = ?1 AND id = ?2 AND ${condition}
			AND (?4 IS NULL OR service_id IN (SELECT value FROM json_each(?4)))`
	)
		.bind(orgId, id, value, appsOf(ctx))
		.first<string>("title");
}

async function currentNumbers(
	env: ServiceCtx["env"],
	orgId: string,
	alert: { service_id: string; environment: string; fingerprint: string }
) {
	const name = incidentName(orgId, alert.service_id, alert.environment, alert.fingerprint);
	try {
		return await env.INCIDENT.getByName(name).numbers();
	} catch (err) {
		console.error("reading an alert's current numbers failed", { err: String(err) });
	}
}

export async function getAlert(ctx: ServiceCtx, id: string) {
	const { env, orgId } = ctx;
	const [found, emails, activity, moments, notes, deliveries, failing] = await env.DB.batch([
		env.DB.prepare(
			`SELECT i.id, i.title, i.state, i.environment, s.name AS service, i.count, i.count_since_open,
				i.first_seen_at, i.last_seen_at, i.sample_r2_key, i.resolved_at, i.resolved_by,
				i.resolve_after_min, i.muted_until, i.new_in_version, ${REACH}, ${SHARED}
			FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ?1 AND i.id = ?2 AND i.state IN ('open', 'acked', 'regressed', 'resolved')
				AND (?3 IS NULL OR i.service_id IN (SELECT value FROM json_each(?3)))`
		).bind(orgId, id, appsOf(ctx)),
		env.DB.prepare(
			`SELECT message_id, transition, recipient, status, error, sent_at, missed_since, summary_id
			FROM notifications
			WHERE org_id = ?1 AND incident_id = ?2
			ORDER BY sent_at DESC LIMIT ${EMAIL_LIMIT + 1}`
		).bind(orgId, id),
		env.DB.prepare(
			`SELECT actor, action, at FROM audit_log
			WHERE org_id = ?1 AND target = ?2 AND action IN
				('incident.ack', 'incident.resolve', 'incident.undo_resolve', 'incident.mute', 'incident.unmute',
				'incident.send_to_agent')
			ORDER BY at DESC, rowid DESC LIMIT ${ACTIVITY_LIMIT}`
		).bind(orgId, id),
		// Apart, so that an alert that keeps coming back doesn't push its notes out.
		env.DB.prepare(
			`SELECT id, kind, at FROM incident_history
			WHERE org_id = ?1 AND incident_id = ?2 AND kind != 'note'
			ORDER BY at DESC, rowid DESC LIMIT ${MOMENT_LIMIT}`
		).bind(orgId, id),
		env.DB.prepare(
			`SELECT actor, body, at FROM incident_history
			WHERE org_id = ?1 AND incident_id = ?2 AND kind = 'note'
			ORDER BY at DESC, rowid DESC LIMIT ${NOTE_LIMIT + 1}`
		).bind(orgId, id),
		env.DB.prepare(
			`SELECT message_id, type, webhook_name, status, error, at FROM webhook_deliveries
			WHERE org_id = ?1 AND incident_id = ?2
			ORDER BY at DESC, rowid DESC LIMIT ${DELIVERY_LIMIT + 1}`
		).bind(orgId, id),
		// The team's webhooks whose latest result is a failure, for a team with no one to email.
		env.DB.prepare(
			`SELECT w.name, w.last_error AS error FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			JOIN webhooks w ON w.org_id = s.org_id AND w.team_id = s.team_id
			WHERE i.org_id = ?1 AND i.id = ?2 AND w.last_error IS NOT NULL
			ORDER BY w.name`
		).bind(orgId, id),
	]);
	const row = found.results[0] as
		| (Omit<AlertRow, "emails"> & {
				count_since_open: number | null;
				sample_r2_key: string | null;
		  })
		| undefined;
	if (!row) throw new NotFoundError("Alert not found");
	const object = row.sample_r2_key ? await env.SAMPLES.get(row.sample_r2_key) : null;
	const current = await currentNumbers(env, orgId, row);
	return {
		...row,
		count: current?.count ?? row.count_since_open ?? row.count,
		total: current?.total ?? row.count,
		last_seen_at: current?.lastSeenAt ?? row.last_seen_at,
		behind: !current,
		current,
		newInVersion: markOf(row),
		since: current?.since,
		version:
			current?.firstSeenVersion ??
			(row.first_seen_version ? { id: row.first_seen_version, tag: undefined } : undefined),
		autoResolve: current?.autoResolve,
		sample: object ? await object.json<ErrorEvent>() : null,
		emails: emails.results.slice(0, EMAIL_LIMIT) as unknown as AlertEmail[],
		olderEmails: emails.results.length > EMAIL_LIMIT,
		activity: activity.results as unknown as AlertActivity[],
		moments: moments.results as unknown as AlertMoment[],
		notes: notes.results.slice(0, NOTE_LIMIT) as unknown as AlertNote[],
		olderNotes: notes.results.length > NOTE_LIMIT,
		deliveries: deliveries.results.slice(0, DELIVERY_LIMIT) as unknown as AlertDelivery[],
		olderDeliveries: deliveries.results.length > DELIVERY_LIMIT,
		failingWebhooks: failing.results as unknown as { name: string; error: string }[],
	};
}
