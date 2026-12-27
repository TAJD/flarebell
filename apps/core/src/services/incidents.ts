import type { ErrorEvent, ErrorKind } from "@flarebell/shared";
import { z } from "zod";
import type { IncidentRow, IncidentState } from "../db/schema";
import { incidentName } from "../incident-types";
import { DEFAULT_RULE } from "../rules-cache";
import { audit, now, type ServiceCtx } from "./context";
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
	muted_until: number | null;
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
	action:
		| "incident.ack"
		| "incident.resolve"
		| "incident.undo_resolve"
		| "incident.mute"
		| "incident.unmute";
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

const sqlList = (states: readonly IncidentState[]) => `(${states.map((s) => `'${s}'`).join(", ")})`;

export async function listAlerts(
	{ env, orgId }: ServiceCtx,
	serviceId: string | null,
	tab: AlertTab,
	errorKind: ErrorKind | null
) {
	const listed = sqlList(ALERT_TABS.flatMap((t) => t.states));
	const at = now();
	// Judged by the time, so that a mute that has just run out counts before the row is saved again.
	const muted = "COALESCE(i.muted_until > ?4, 0)";
	const [rows, byState, otherKinds] = await env.DB.batch([
		env.DB.prepare(
			`SELECT i.id, i.title, i.state, i.environment, s.name AS service,
				COALESCE(i.count_since_open, i.count) AS count, i.first_seen_at, i.last_seen_at,
				i.resolved_at, i.resolved_by, i.error_message, i.resolve_after_min, i.muted_until, ${REACH},
				(SELECT COUNT(*) FROM notifications n
					WHERE n.org_id = i.org_id AND n.incident_id = i.id
						AND (n.status = 'sent' OR n.summary_id NOT LIKE 'muted:%')) AS emails
			FROM incidents i
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ?1 AND i.state IN ${sqlList(ALERT_TABS.find((t) => t.id === tab)?.states ?? [])}
				AND ${muted} = ${Number(tab === "muted")}
				AND (?2 IS NULL OR i.service_id = ?2)
				AND (?3 IS NULL OR COALESCE(i.error_kind, 'request') = ?3)
			ORDER BY i.last_seen_at DESC
			LIMIT ${ALERT_LIMIT}`
		).bind(orgId, serviceId, errorKind, at),
		env.DB.prepare(
			`SELECT i.state, ${muted} AS muted, COUNT(*) AS total FROM incidents i
			WHERE i.org_id = ?1 AND i.state IN ${listed}
				AND (?2 IS NULL OR i.service_id = ?2)
				AND (?3 IS NULL OR COALESCE(i.error_kind, 'request') = ?3)
			GROUP BY 1, 2`
		).bind(orgId, serviceId, errorKind, at),
		env.DB.prepare(
			`SELECT 1 FROM incidents
			WHERE org_id = ?1 AND state IN ${listed} AND (?2 IS NULL OR service_id = ?2)
				AND error_kind IS NOT NULL
			LIMIT 1`
		).bind(orgId, serviceId),
	]);
	const counts: Record<AlertTab, number> = { review: 0, acked: 0, resolved: 0, muted: 0 };
	type Counted = { state: IncidentState; muted: number; total: number };
	for (const { state, muted, total } of byState.results as Counted[]) {
		counts[tabOf(state, muted === 1)] += total;
	}
	return {
		rows: rows.results as unknown as AlertRow[],
		counts,
		/** Whether any of the app's alerts is for something other than a web request. */
		otherKinds: otherKinds.results.length > 0,
	};
}

/** The alert's title, if it is acknowledged, resolved or muted now, whichever is asked. */
export async function alertTitle(
	{ env, orgId }: ServiceCtx,
	id: string,
	is: "acked" | "resolved" | "muted"
) {
	const [condition, value] = is === "muted" ? ["muted_until > ?", now()] : ["state = ?", is];
	return env.DB.prepare(`SELECT title FROM incidents WHERE org_id = ? AND id = ? AND ${condition}`)
		.bind(orgId, id, value)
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
				i.fingerprint, i.app_fingerprint, i.resolved_at, i.resolved_by, i.resolve_after_min,
				i.muted_until, ${REACH}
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
			WHERE org_id = ?1 AND target = ?2 AND action IN
				('incident.ack', 'incident.resolve', 'incident.undo_resolve', 'incident.mute', 'incident.unmute')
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

type Stub = ReturnType<ServiceCtx["env"]["INCIDENT"]["getByName"]>;

async function changeAlert(
	ctx: ServiceCtx,
	id: string,
	action: AlertActivity["action"],
	change: (stub: Stub) => Promise<boolean>,
	also: D1PreparedStatement[] = []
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
	const changed = await change(stub);
	if (changed) await env.DB.batch([audit(ctx, action, id), ...also]);
	return changed;
}

export const acknowledgeAlert = (ctx: ServiceCtx, id: string) =>
	changeAlert(ctx, id, "incident.ack", (stub) => stub.ack(ctx.actor));
export const resolveAlert = (ctx: ServiceCtx, id: string) =>
	changeAlert(ctx, id, "incident.resolve", (stub) => stub.resolve(ctx.actor));
export const undoResolveAlert = (ctx: ServiceCtx, id: string) =>
	changeAlert(ctx, id, "incident.undo_resolve", (stub) => stub.undoResolve());

/** How long an alert can be muted for. No seconds means until someone unmutes it. */
export const MUTE_LENGTHS = [
	{ id: "1h", label: "1 hour", seconds: 60 * 60 },
	{ id: "1d", label: "1 day", seconds: 24 * 60 * 60 },
	{ id: "1w", label: "1 week", seconds: 7 * 24 * 60 * 60 },
	{ id: "unmuted", label: "Until someone unmutes it", seconds: null },
] as const;

export const muteAlert = (ctx: ServiceCtx, id: string, seconds: number | null) =>
	changeAlert(ctx, id, "incident.mute", (stub) => stub.mute(seconds, ctx.actor), [
		// Emails held back by the hourly limit or waiting for a catch-up are dropped now, so that
		// they don't go out once the mute ends.
		ctx.env.DB.prepare(
			`UPDATE notifications SET summary_id = ?
			WHERE org_id = ? AND incident_id = ? AND summary_id IS NULL AND status IN ('failed', 'capped')`
		).bind(`muted:${crypto.randomUUID()}`, ctx.orgId, id),
	]);
export const unmuteAlert = (ctx: ServiceCtx, id: string) =>
	changeAlert(ctx, id, "incident.unmute", (stub) => stub.unmute());
