// Alerts handed to an agent as Projektor tickets. Projektor can't tell a second request for a
// ticket from the first, so a hand-off is claimed here before it is asked, and searched for
// before it is asked again.

import { z } from "zod";
import { alertAnswer } from "../api/format";
import type { Env } from "../env";
import { returnComment, ticketBody, ticketTitle } from "../handoff-ticket";
import type { IncidentIdentity, Version } from "../incident-types";
import {
	callTool,
	type Projektor,
	projektorConfig,
	type ToolResult,
	UNREADABLE_ANSWER,
} from "../notifier/projektor";
import { audit, now, type ServiceCtx } from "./context";
import { NotFoundError, ValidationError } from "./errors";
import { getAlert } from "./incidents";

export const DAILY_LIMIT = 10;
/** Longer than a search and a filing can take together. */
export const STALE_SEC = 60;
const COMMENT_GAP_SEC = 60 * 60;
const DAY_SEC = 86_400;

const startOfDay = (at: number) => at - (at % DAY_SEC);

export const SendToAgent = z.strictObject({ alertId: z.string() });

export const SetProject = z.strictObject({
	serviceId: z.string(),
	project: z
		.string()
		.trim()
		.regex(
			/^([A-Za-z][A-Za-z0-9]{0,9})?$/,
			"Use up to 10 letters and numbers, starting with a letter, or leave it empty."
		)
		.transform((key) => key.toUpperCase()),
});

async function checkProject(env: ServiceCtx["env"], project: string) {
	const notSaved = (why: string) =>
		new ValidationError([{ field: "project", message: `Not saved: ${why}.` }]);
	const projektor = projektorConfig(env);
	if (!projektor) throw notSaved("Flarebell isn't connected to a Projektor");
	// Not `list_issues`: Projektor answers a key it doesn't have with an empty list.
	const answer = await callTool(projektor, "list_projects", { writable: true });
	if (answer.status !== "ok") throw notSaved(answer.error);
	if (!Array.isArray(answer.value)) throw notSaved(UNREADABLE_ANSWER);
	if (!answer.value.some((row) => row?.key === project)) {
		throw notSaved(`Projektor has no project ${project} that this token can write to`);
	}
}

/** Saved only if the token can write to it. A blank key turns the button off. */
export async function setProject(
	ctx: ServiceCtx,
	{ serviceId, project }: z.output<typeof SetProject>
) {
	const { env, orgId } = ctx;
	const app = await env.DB.prepare("SELECT 1 FROM services WHERE org_id = ? AND id = ?")
		.bind(orgId, serviceId)
		.first();
	if (!app) throw new NotFoundError("Service not found");
	if (project) await checkProject(env, project);
	await env.DB.batch([
		env.DB.prepare("UPDATE services SET projektor_project = ? WHERE org_id = ? AND id = ?").bind(
			project || null,
			orgId,
			serviceId
		),
		audit(ctx, "handoff.set_project", serviceId, { project: project || null }),
	]);
}

interface Claim {
	id: string;
	project: string;
	attempts: number;
}

/** One statement, so that of two presses at once only one gets the hand-off. */
function claim({ env, orgId }: ServiceCtx, alertId: string) {
	const at = now();
	return env.DB.prepare(
		`INSERT INTO handoffs
			(id, org_id, incident_id, service_id, project, status, attempts, started_at, created_at)
		SELECT ?1, i.org_id, i.id, i.service_id, s.projektor_project, 'filing', 1, ?2, ?2
		FROM incidents i JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
		WHERE i.org_id = ?3 AND i.id = ?4 AND s.projektor_project IS NOT NULL
			AND NOT EXISTS (SELECT 1 FROM handoff_settings WHERE org_id = ?3 AND stopped = 1)
			AND (EXISTS (SELECT 1 FROM handoffs WHERE org_id = ?3 AND incident_id = ?4)
				OR (SELECT count(*) FROM handoffs
					WHERE org_id = ?3 AND service_id = i.service_id AND created_at >= ?5) < ?6)
		ON CONFLICT (org_id, incident_id) DO UPDATE
			SET status = 'filing', error = NULL, attempts = attempts + 1, started_at = ?2
			WHERE handoffs.status = 'failed' OR (handoffs.status = 'filing' AND handoffs.started_at < ?2 - ?7)
		RETURNING id, project, attempts`
	)
		.bind(crypto.randomUUID(), at, orgId, alertId, startOfDay(at), DAILY_LIMIT, STALE_SEC)
		.first<Claim>();
}

const refPattern = (project: string) => new RegExp(`^${project}-[1-9][0-9]*$`);

type Filing = { ref: string } | Exclude<ToolResult, { status: "ok" }>;

const UNREADABLE: Filing = { status: "unsure", error: UNREADABLE_ANSWER };

async function file(
	projektor: Projektor,
	{ id, project, attempts }: Claim,
	alert: ReturnType<typeof alertAnswer>
): Promise<Filing> {
	if (attempts > 1) {
		const found = await callTool(projektor, "search_issues", {
			query: id,
			projectId: project,
			limit: 1,
		});
		if (found.status !== "ok") return found;
		const items = (found.value as { items?: { ref?: unknown }[] } | null)?.items;
		if (!Array.isArray(items)) return UNREADABLE;
		if (items.length) {
			const ref = String(items[0].ref);
			return refPattern(project).test(ref) ? { ref } : UNREADABLE;
		}
	}
	const created = await callTool(projektor, "create_issue", {
		projectId: project,
		title: ticketTitle(alert),
		body: ticketBody(alert, id),
		type: "bug",
		status: "todo",
		labels: ["flarebell", "from-error-report"],
	});
	if (created.status !== "ok") return created;
	const number = (created.value as { number?: unknown } | null)?.number;
	return Number.isInteger(number) && (number as number) > 0
		? { ref: `${project}-${number}` }
		: UNREADABLE;
}

async function finish(ctx: ServiceCtx, alertId: string, { id, attempts }: Claim, filing: Filing) {
	const { env, orgId } = ctx;
	if ("ref" in filing) {
		// A late "filed" still counts, whichever attempt it answers.
		const written = await env.DB.prepare(
			`UPDATE handoffs SET status = 'filed', ref = ?, error = NULL
			WHERE org_id = ? AND id = ? AND status != 'filed'`
		)
			.bind(filing.ref, orgId, id)
			.run();
		if (written.meta.changes) {
			await audit(ctx, "incident.send_to_agent", alertId, { ref: filing.ref }).run();
		}
		return;
	}
	// Unsure stays `filing`, so that the next press waits and then searches.
	await env.DB.prepare(
		`UPDATE handoffs SET status = ?, error = ?
		WHERE org_id = ? AND id = ? AND attempts = ? AND status != 'filed'`
	)
		.bind(filing.status === "refused" ? "failed" : "filing", filing.error, orgId, id, attempts)
		.run();
}

/** Does nothing when it may not: the alert's page says why. */
export async function sendToAgent(ctx: ServiceCtx, { alertId }: z.output<typeof SendToAgent>) {
	const projektor = projektorConfig(ctx.env);
	if (!projektor) return;
	const alert = alertAnswer(await getAlert(ctx, alertId), ctx.env);
	const claimed = await claim(ctx, alertId);
	if (!claimed) return;
	await finish(ctx, alertId, claimed, await file(projektor, claimed, alert));
}

export interface Comeback {
	at: number;
	count: number;
	version?: Version;
}

/** False if Projektor didn't take the comment, so that it is tried again. */
export async function commentOnReturn(
	env: Env,
	{ orgId, serviceId, environment, fingerprint }: IncidentIdentity,
	comeback: Comeback
): Promise<boolean> {
	const projektor = projektorConfig(env);
	if (!projektor) return true;
	// Found by its unique columns: D1's id for the alert can differ from the object's.
	const due = await env.DB.prepare(
		`SELECT h.id, h.ref, i.id AS alert FROM incidents i
		JOIN handoffs h ON h.org_id = i.org_id AND h.incident_id = i.id AND h.status = 'filed'
		WHERE i.org_id = ?1 AND i.service_id = ?2 AND i.environment = ?3 AND i.fingerprint = ?4
			AND (h.commented_at IS NULL OR h.commented_at <= ?5)
			AND NOT EXISTS (SELECT 1 FROM handoff_settings WHERE org_id = ?1 AND stopped = 1)`
	)
		.bind(orgId, serviceId, environment, fingerprint, now() - COMMENT_GAP_SEC)
		.first<{ id: string; ref: string; alert: string }>();
	if (!due) return true;
	const url = new URL(`/admin/alerts/${encodeURIComponent(due.alert)}`, env.PUBLIC_URL).href;
	const answer = await callTool(projektor, "add_comment", {
		issueId: due.ref,
		body: returnComment(comeback, url),
	});
	const error = answer.status === "ok" ? null : answer.error;
	await env.DB.prepare(
		`UPDATE handoffs SET comment_error = ?, commented_at = COALESCE(?, commented_at)
		WHERE org_id = ? AND id = ?`
	)
		.bind(error, error ? null : now(), orgId, due.id)
		.run();
	return !error;
}

export const ticketHref = ({ url }: Projektor, ref: string) => {
	const at = ref.lastIndexOf("-");
	return `${url.origin}/projects/${ref.slice(0, at)}/issues/${ref.slice(at + 1)}/`;
};

export type AlertHandoff =
	| { state: "off" | "stopped" | "limit" }
	| { state: "ready"; project: string }
	| { state: "filed"; ref: string; href?: string; commentError?: string }
	| { state: "sending" }
	/** `retry` is false while the last attempt may still be at work. */
	| { state: "failed"; project: string; error: string; retry: boolean };

/** What the alert's page shows about handing it to an agent. */
export async function alertHandoff(ctx: ServiceCtx, alertId: string): Promise<AlertHandoff> {
	const { env, orgId } = ctx;
	const at = now();
	const row = await env.DB.prepare(
		`SELECT s.projektor_project, h.status, h.project, h.ref, h.error, h.started_at, h.comment_error,
			EXISTS (SELECT 1 FROM handoff_settings WHERE org_id = ?1 AND stopped = 1) AS stopped,
			(SELECT count(*) FROM handoffs c
				WHERE c.org_id = ?1 AND c.service_id = i.service_id AND c.created_at >= ?3) AS today
		FROM incidents i
		JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
		LEFT JOIN handoffs h ON h.org_id = i.org_id AND h.incident_id = i.id
		WHERE i.org_id = ?1 AND i.id = ?2`
	)
		.bind(orgId, alertId, startOfDay(at))
		.first<{
			projektor_project: string | null;
			status: "filing" | "failed" | "filed" | null;
			project: string | null;
			ref: string | null;
			error: string | null;
			started_at: number | null;
			comment_error: string | null;
			stopped: number;
			today: number;
		}>();
	if (!row) throw new NotFoundError("Alert not found");
	const projektor = projektorConfig(env);
	if (row.status === "filed") {
		const ref = row.ref as string;
		const href = projektor && ticketHref(projektor, ref);
		return { state: "filed", ref, href, commentError: row.comment_error ?? undefined };
	}
	if (!projektor || !row.projektor_project) return { state: "off" };
	if (row.stopped) return { state: "stopped" };
	if (!row.status) {
		return row.today >= DAILY_LIMIT
			? { state: "limit" }
			: { state: "ready", project: row.projektor_project };
	}
	const retry = row.status === "failed" || (row.started_at as number) < at - STALE_SEC;
	if (!retry && !row.error) return { state: "sending" };
	return {
		state: "failed",
		project: row.project as string,
		error: row.error ?? "Flarebell didn't hear the outcome",
		retry,
	};
}

export async function handoffStatus({ env, orgId }: ServiceCtx) {
	const [stopped, apps] = await env.DB.batch([
		env.DB.prepare("SELECT stopped FROM handoff_settings WHERE org_id = ?").bind(orgId),
		env.DB.prepare(
			`SELECT id, name, projektor_project AS project FROM services
			WHERE org_id = ? AND projektor_project IS NOT NULL ORDER BY name`
		).bind(orgId),
	]);
	return {
		host: projektorConfig(env)?.url.host,
		stopped: (stopped.results[0] as { stopped: number } | undefined)?.stopped === 1,
		apps: apps.results as unknown as { id: string; name: string; project: string }[],
	};
}

async function setStopped(ctx: ServiceCtx, stopped: boolean) {
	await ctx.env.DB.batch([
		ctx.env.DB.prepare(
			`INSERT INTO handoff_settings (org_id, stopped) VALUES (?, ?)
			ON CONFLICT (org_id) DO UPDATE SET stopped = excluded.stopped`
		).bind(ctx.orgId, Number(stopped)),
		audit(ctx, stopped ? "handoff.stop" : "handoff.start", ctx.orgId),
	]);
}

export const stopHandoffs = (ctx: ServiceCtx) => setStopped(ctx, true);
export const startHandoffs = (ctx: ServiceCtx) => setStopped(ctx, false);
