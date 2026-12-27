import type { ErrorEvent, ErrorKind } from "@flarebell/shared";
import { z } from "zod";
import type { IncidentRow, IncidentState } from "../db/schema";
import { incidentName } from "../incident-types";
import { DEFAULT_RULE } from "../rules-cache";
import { audit, type ServiceCtx } from "./context";
import { NotFoundError } from "./errors";

export const IncidentId = z.strictObject({ incidentId: z.string() });

export async function getIncident(
	{ env, orgId }: ServiceCtx,
	{ incidentId }: z.output<typeof IncidentId>
) {
	const row = await env.DB.prepare("SELECT * FROM incidents WHERE org_id = ? AND id = ?")
		.bind(orgId, incidentId)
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
		sample: sample ? await sample.json<ErrorEvent>() : null,
	};
}

const ALERT_LIMIT = 50;
const EMAIL_LIMIT = 100;
const ACTIVITY_LIMIT = 50;
// Whether the incident's environment sends email, and whether anyone on the team can get it.
const REACH = `EXISTS (SELECT 1 FROM json_each(s.alert_environments_json) WHERE value = i.environment) AS sends,
	EXISTS (SELECT 1 FROM team_members m
		WHERE m.org_id = s.org_id AND m.team_id = s.team_id AND m.verified_at IS NOT NULL) AS confirmed`;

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
	emails: number;
	sends: number;
	confirmed: number;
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

export interface AlertActivity {
	actor: string;
	action: "incident.ack" | "incident.resolve" | "incident.undo_resolve";
	at: number;
}

export async function listServiceOptions({ env, orgId }: ServiceCtx) {
	const { results } = await env.DB.prepare(
		"SELECT id, name FROM services WHERE org_id = ? ORDER BY name"
	)
		.bind(orgId)
		.all<{ id: string; name: string }>();
	return results;
}

/** The tabs of the alerts page. Every listed alert is in exactly one. */
export const ALERT_TABS = [
	{ id: "review", label: "To review", states: ["open", "regressed"] },
	{ id: "acked", label: "Acknowledged", states: ["acked"] },
	{ id: "resolved", label: "Resolved", states: ["resolved"] },
] as const satisfies readonly { id: string; label: string; states: readonly IncidentState[] }[];

export type AlertTab = (typeof ALERT_TABS)[number]["id"];

export const tabOf = (state: IncidentState): AlertTab =>
	ALERT_TABS.find((tab) => (tab.states as readonly IncidentState[]).includes(state))?.id ??
	"review";

// The stored last seen times can be this far behind, so a shorter resolve time can't be judged.
const LIST_LAG_MIN = 10;

export function failingNow(
	alert: Pick<AlertRow, "state" | "last_seen_at" | "resolve_after_min">,
	now: number
): boolean {
	const within = Math.max(alert.resolve_after_min ?? DEFAULT_RULE.resolveAfterMin, LIST_LAG_MIN);
	return tabOf(alert.state) !== "resolved" && now - alert.last_seen_at < within * 60;
}

const sqlList = (states: readonly IncidentState[]) => `(${states.map((s) => `'${s}'`).join(", ")})`;

export async function listAlerts(
	{ env, orgId }: ServiceCtx,
	serviceId: string | null,
	tab: AlertTab,
	errorKind: ErrorKind | null
) {
	const listed = sqlList(ALERT_TABS.flatMap((t) => t.states));
	const [rows, byState, otherKinds] = await env.DB.batch([
		env.DB.prepare(
			`SELECT i.id, i.title, i.state, i.environment, s.name AS service,
				COALESCE(i.count_since_open, i.count) AS count, i.first_seen_at, i.last_seen_at,
				i.resolved_at, i.resolved_by, i.error_message, i.resolve_after_min, ${REACH},
				(SELECT COUNT(*) FROM notifications n
					WHERE n.org_id = i.org_id AND n.incident_id = i.id
						AND (n.status = 'sent' OR n.summary_id IS NOT NULL)) AS emails
			FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ?1 AND i.state IN ${sqlList(ALERT_TABS.find((t) => t.id === tab)?.states ?? [])}
				AND (?2 IS NULL OR i.service_id = ?2)
				AND (?3 IS NULL OR COALESCE(i.error_kind, 'request') = ?3)
			ORDER BY i.last_seen_at DESC
			LIMIT ${ALERT_LIMIT}`
		).bind(orgId, serviceId, errorKind),
		env.DB.prepare(
			`SELECT state, COUNT(*) AS total FROM incidents
			WHERE org_id = ?1 AND state IN ${listed}
				AND (?2 IS NULL OR service_id = ?2)
				AND (?3 IS NULL OR COALESCE(error_kind, 'request') = ?3)
			GROUP BY state`
		).bind(orgId, serviceId, errorKind),
		env.DB.prepare(
			`SELECT 1 FROM incidents
			WHERE org_id = ?1 AND state IN ${listed} AND (?2 IS NULL OR service_id = ?2)
				AND error_kind IS NOT NULL
			LIMIT 1`
		).bind(orgId, serviceId),
	]);
	const counts: Record<AlertTab, number> = { review: 0, acked: 0, resolved: 0 };
	for (const { state, total } of byState.results as { state: IncidentState; total: number }[]) {
		counts[tabOf(state)] += total;
	}
	return {
		rows: rows.results as unknown as AlertRow[],
		counts,
		/** Whether any of the app's alerts is for something other than a web request. */
		otherKinds: otherKinds.results.length > 0,
	};
}

/** The alert's title, if it is in that state now. */
export async function alertTitle({ env, orgId }: ServiceCtx, id: string, state: IncidentState) {
	return env.DB.prepare("SELECT title FROM incidents WHERE org_id = ? AND id = ? AND state = ?")
		.bind(orgId, id, state)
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

export async function getAlert({ env, orgId }: ServiceCtx, id: string) {
	const [found, emails, activity] = await env.DB.batch([
		env.DB.prepare(
			`SELECT i.id, i.title, i.state, i.environment, s.name AS service, i.count, i.count_since_open,
				i.first_seen_at, i.last_seen_at, i.first_seen_version, i.sample_r2_key, i.service_id,
				i.fingerprint, i.app_fingerprint, i.resolved_at, i.resolved_by, i.resolve_after_min, ${REACH}
			FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ?1 AND i.id = ?2 AND i.state IN ('open', 'acked', 'regressed', 'resolved')`
		).bind(orgId, id),
		env.DB.prepare(
			`SELECT message_id, transition, recipient, status, error, sent_at, missed_since, summary_id
			FROM notifications
			WHERE org_id = ?1 AND incident_id = ?2
			ORDER BY sent_at DESC LIMIT ${EMAIL_LIMIT + 1}`
		).bind(orgId, id),
		env.DB.prepare(
			`SELECT actor, action, at FROM audit_log
			WHERE org_id = ?1 AND target = ?2 AND action IN ('incident.ack', 'incident.resolve', 'incident.undo_resolve')
			ORDER BY at DESC, rowid DESC LIMIT ${ACTIVITY_LIMIT}`
		).bind(orgId, id),
	]);
	const row = found.results[0] as
		| (Omit<AlertRow, "emails" | "error_message"> & {
				count_since_open: number | null;
				service_id: string;
				fingerprint: string;
				app_fingerprint: string | null;
				first_seen_version: string | null;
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
		since: current?.since,
		version:
			current?.firstSeenVersion ??
			(row.first_seen_version ? { id: row.first_seen_version, tag: undefined } : undefined),
		autoResolve: current?.autoResolve,
		sample: object ? await object.json<ErrorEvent>() : null,
		emails: emails.results.slice(0, EMAIL_LIMIT) as unknown as AlertEmail[],
		olderEmails: emails.results.length > EMAIL_LIMIT,
		activity: activity.results as unknown as AlertActivity[],
	};
}

async function changeAlert(
	ctx: ServiceCtx,
	id: string,
	action: "ack" | "resolve" | "undo_resolve"
) {
	const { env, orgId } = ctx;
	const row = await env.DB.prepare(
		`SELECT service_id, environment, fingerprint FROM incidents
		WHERE org_id = ? AND id = ? AND state IN ('open', 'acked', 'regressed', 'resolved')`
	)
		.bind(orgId, id)
		.first<{ service_id: string; environment: string; fingerprint: string }>();
	if (!row) throw new NotFoundError("Alert not found");
	const stub = env.INCIDENT.getByName(
		incidentName(orgId, row.service_id, row.environment, row.fingerprint)
	);
	const changed = await {
		ack: () => stub.ack(ctx.actor),
		resolve: () => stub.resolve(ctx.actor),
		undo_resolve: () => stub.undoResolve(),
	}[action]();
	if (changed) await audit(ctx, `incident.${action}`, id).run();
	return changed;
}

export const acknowledgeAlert = (ctx: ServiceCtx, id: string) => changeAlert(ctx, id, "ack");
export const resolveAlert = (ctx: ServiceCtx, id: string) => changeAlert(ctx, id, "resolve");
export const undoResolveAlert = (ctx: ServiceCtx, id: string) =>
	changeAlert(ctx, id, "undo_resolve");
