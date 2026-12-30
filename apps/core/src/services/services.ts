import { PRIVACY_LEVELS } from "@flarebell/shared";
import { z } from "zod";
import type { ServiceRow } from "../db/schema";
import { clearIntegrationStates, integrationIdsOf } from "../ingest/state";
import { clearServiceConfig } from "../rules-cache";
import { audit, now, type ServiceCtx } from "./context";
import { NotFoundError, orConflict } from "./errors";
import { getTeam } from "./teams";

const fields = {
	name: z.string().trim().min(1).max(100),
	teamId: z.string(),
	workerScript: z.string().trim().min(1).max(100).nullable(),
	alertEnvironments: z.array(z.string().trim().min(1).max(50)).max(20),
	privacy: z.enum(PRIVACY_LEVELS),
	/** Whether webhooks are sent the error message, which is text from outside. */
	shareMessages: z.boolean(),
};

export const ServiceId = z.strictObject({ serviceId: z.string() });
export const CreateService = z.strictObject({
	...fields,
	workerScript: fields.workerScript.default(null),
	alertEnvironments: fields.alertEnvironments.default(["production"]),
	privacy: fields.privacy.default("standard"),
	shareMessages: fields.shareMessages.default(false),
});
export const UpdateService = z.strictObject(fields).partial().extend(ServiceId.shape);

const NAME_TAKEN = "A service with this name already exists";

/** Writes a taken name as the other app spells it, so that UNIQUE refuses it whatever its capitals. */
const uniqueName = (org: string, id: string, name: string) =>
	`COALESCE((SELECT name FROM services
		WHERE org_id = ${org} AND id != ${id} AND name = ${name} COLLATE NOCASE LIMIT 1), ${name})`;

const toService = (row: ServiceRow) => ({
	id: row.id,
	name: row.name,
	teamId: row.team_id,
	workerScript: row.worker_script,
	alertEnvironments: JSON.parse(row.alert_environments_json) as string[],
	privacy: row.privacy,
	shareMessages: row.share_messages === 1,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

export async function listServices({ env, orgId }: ServiceCtx) {
	const { results } = await env.DB.prepare("SELECT * FROM services WHERE org_id = ? ORDER BY name")
		.bind(orgId)
		.all<ServiceRow>();
	return { services: results.map(toService) };
}

export async function getService(
	{ env, orgId }: ServiceCtx,
	{ serviceId }: z.output<typeof ServiceId>
) {
	const row = await env.DB.prepare("SELECT * FROM services WHERE org_id = ? AND id = ?")
		.bind(orgId, serviceId)
		.first<ServiceRow>();
	if (!row) throw new NotFoundError("Service not found");
	return toService(row);
}

export const serviceStatements = (
	ctx: ServiceCtx,
	serviceId: string,
	input: z.output<typeof CreateService>,
	at: number
) => [
	ctx.env.DB.prepare(
		`INSERT INTO services (id, org_id, team_id, name, worker_script, alert_environments_json,
			privacy, share_messages, created_at, updated_at)
		VALUES (?1, ?2, ?3, ${uniqueName("?2", "?1", "?4")}, ?5, ?6, ?7, ?8, ?9, ?10)`
	).bind(
		serviceId,
		ctx.orgId,
		input.teamId,
		input.name,
		input.workerScript,
		JSON.stringify(input.alertEnvironments),
		input.privacy,
		Number(input.shareMessages),
		at,
		at
	),
	audit(ctx, "service.create", serviceId, input),
];

export async function createService(ctx: ServiceCtx, input: z.output<typeof CreateService>) {
	await getTeam(ctx, input);
	const serviceId = crypto.randomUUID();
	await orConflict(ctx.env.DB.batch(serviceStatements(ctx, serviceId, input, now())), NAME_TAKEN);
	await clearServiceConfig(ctx.env, input.name, ctx.orgId);
	return getService(ctx, { serviceId });
}

type Service = Awaited<ReturnType<typeof getService>>;
type ServiceChanges = Omit<z.output<typeof UpdateService>, "serviceId">;

export function serviceUpdateStatements(
	ctx: ServiceCtx,
	current: Service,
	changes: ServiceChanges,
	at: number
) {
	const next = { ...current, ...changes };
	return [
		ctx.env.DB.prepare(
			`UPDATE services SET team_id = ?1,
				name = CASE WHEN name = ?2 THEN name ELSE ${uniqueName("?8", "?9", "?2")} END,
				worker_script = ?3, alert_environments_json = ?4,
				privacy = ?5, share_messages = ?6, updated_at = ?7
			WHERE org_id = ?8 AND id = ?9`
		).bind(
			next.teamId,
			next.name,
			next.workerScript,
			JSON.stringify(next.alertEnvironments),
			next.privacy,
			Number(next.shareMessages),
			at,
			ctx.orgId,
			current.id
		),
		audit(ctx, "service.update", current.id, changes),
	];
}

export async function updateService(
	ctx: ServiceCtx,
	{ serviceId, ...changes }: z.output<typeof UpdateService>
) {
	const current = await getService(ctx, { serviceId });
	const next = { ...current, ...changes };
	await getTeam(ctx, next);
	await orConflict(
		ctx.env.DB.batch(serviceUpdateStatements(ctx, current, changes, now())),
		NAME_TAKEN
	);
	await clearServiceConfig(ctx.env, current.name, ctx.orgId);
	if (next.name !== current.name) {
		await clearServiceConfig(ctx.env, next.name, ctx.orgId);
		await clearIntegrationStates(
			ctx.env,
			ctx.orgId,
			await integrationIdsOf(ctx.env.DB, ctx.orgId, serviceId)
		);
	}
	return getService(ctx, { serviceId });
}

export async function deleteService(ctx: ServiceCtx, { serviceId }: z.output<typeof ServiceId>) {
	const { name } = await getService(ctx, { serviceId });
	const { DB } = ctx.env;
	const integrationIds = await integrationIdsOf(DB, ctx.orgId, serviceId);
	await DB.batch([
		...["notifications", "incident_history", "webhook_deliveries", "handoffs"].map((table) =>
			DB.prepare(
				`DELETE FROM ${table} WHERE org_id = ?1 AND incident_id IN
					(SELECT id FROM incidents WHERE org_id = ?1 AND service_id = ?2)`
			).bind(ctx.orgId, serviceId)
		),
		DB.prepare(
			`DELETE FROM integration_keys WHERE org_id = ?1 AND integration_id IN
				(SELECT id FROM integrations WHERE org_id = ?1 AND service_id = ?2)`
		).bind(ctx.orgId, serviceId),
		...["incidents", "deployments", "rules", "integrations"].map((table) =>
			DB.prepare(`DELETE FROM ${table} WHERE org_id = ? AND service_id = ?`).bind(
				ctx.orgId,
				serviceId
			)
		),
		DB.prepare("DELETE FROM services WHERE org_id = ? AND id = ?").bind(ctx.orgId, serviceId),
		audit(ctx, "service.delete", serviceId, { name }),
	]);
	await clearServiceConfig(ctx.env, name, ctx.orgId);
	await clearIntegrationStates(ctx.env, ctx.orgId, integrationIds);
}
