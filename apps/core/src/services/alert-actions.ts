import { incidentName } from "../incident-types";
import { appsOf, audit, now, type ServiceCtx } from "./context";
import { NotFoundError } from "./errors";
import type { AlertActivity } from "./incidents";

type Stub = ReturnType<ServiceCtx["env"]["INCIDENT"]["getByName"]>;

/** The alert, if it has a page and the caller may see it. */
async function findAlert(ctx: ServiceCtx, id: string) {
	const row = await ctx.env.DB.prepare(
		`SELECT service_id, environment, fingerprint FROM incidents
		WHERE org_id = ?1 AND id = ?2 AND state IN ('open', 'acked', 'regressed', 'resolved')
			AND (?3 IS NULL OR service_id IN (SELECT value FROM json_each(?3)))`
	)
		.bind(ctx.orgId, id, appsOf(ctx))
		.first<{ service_id: string; environment: string; fingerprint: string }>();
	if (!row) throw new NotFoundError("Alert not found");
	return row;
}

async function changeAlert(
	ctx: ServiceCtx,
	id: string,
	action: AlertActivity["action"],
	change: (stub: Stub) => Promise<boolean>,
	also: D1PreparedStatement[] = []
) {
	const { env, orgId } = ctx;
	const row = await findAlert(ctx, id);
	const stub = env.INCIDENT.getByName(
		incidentName(orgId, row.service_id, row.environment, row.fingerprint)
	);
	const changed = await change(stub);
	if (changed) await env.DB.batch([audit(ctx, action, id), ...also]);
	return changed;
}

/** The text isn't copied to the audit log, which is kept for longer than the alert. */
export async function addNote(ctx: ServiceCtx, id: string, text: string): Promise<void> {
	await findAlert(ctx, id);
	await ctx.env.DB.batch([
		// From the alert's row, so that one deleted just now is left no note.
		ctx.env.DB.prepare(
			`INSERT INTO incident_history (id, org_id, incident_id, kind, actor, body, at)
			SELECT ?1, org_id, id, 'note', ?2, ?3, ?4 FROM incidents WHERE org_id = ?5 AND id = ?6`
		).bind(crypto.randomUUID(), ctx.actor, text, now(), ctx.orgId, id),
		audit(ctx, "incident.note", id),
	]);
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
