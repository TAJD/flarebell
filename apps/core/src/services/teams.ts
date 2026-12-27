import { z } from "zod";
import type { TeamRow } from "../db/schema";
import { audit, now, type ServiceCtx } from "./context";
import { ConflictError, NotFoundError, orConflict } from "./errors";

export const TeamId = z.strictObject({ teamId: z.string() });
export const CreateTeam = z.strictObject({ name: z.string().trim().min(1).max(100) });
export const UpdateTeam = TeamId.extend(CreateTeam.shape);

const NAME_TAKEN = "A team with this name already exists";

const toTeam = (row: TeamRow) => ({
	id: row.id,
	name: row.name,
	createdAt: row.created_at,
	updatedAt: row.updated_at,
});

export async function listTeams({ env, orgId }: ServiceCtx) {
	const { results } = await env.DB.prepare("SELECT * FROM teams WHERE org_id = ? ORDER BY name")
		.bind(orgId)
		.all<TeamRow>();
	return { teams: results.map(toTeam) };
}

export async function getTeam({ env, orgId }: ServiceCtx, { teamId }: z.output<typeof TeamId>) {
	const row = await env.DB.prepare("SELECT * FROM teams WHERE org_id = ? AND id = ?")
		.bind(orgId, teamId)
		.first<TeamRow>();
	if (!row) throw new NotFoundError("Team not found");
	return toTeam(row);
}

export const teamStatements = (ctx: ServiceCtx, teamId: string, name: string, at: number) => [
	ctx.env.DB.prepare(
		"INSERT INTO teams (id, org_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
	).bind(teamId, ctx.orgId, name, at, at),
	audit(ctx, "team.create", teamId, { name }),
];

export async function createTeam(ctx: ServiceCtx, { name }: z.output<typeof CreateTeam>) {
	const teamId = crypto.randomUUID();
	await orConflict(ctx.env.DB.batch(teamStatements(ctx, teamId, name, now())), NAME_TAKEN);
	return getTeam(ctx, { teamId });
}

export async function updateTeam(ctx: ServiceCtx, { teamId, name }: z.output<typeof UpdateTeam>) {
	await getTeam(ctx, { teamId });
	await orConflict(
		ctx.env.DB.batch([
			ctx.env.DB.prepare(
				"UPDATE teams SET name = ?, updated_at = ? WHERE org_id = ? AND id = ?"
			).bind(name, now(), ctx.orgId, teamId),
			audit(ctx, "team.update", teamId, { name }),
		]),
		NAME_TAKEN
	);
	return getTeam(ctx, { teamId });
}

export async function deleteTeam(ctx: ServiceCtx, { teamId }: z.output<typeof TeamId>) {
	const { name } = await getTeam(ctx, { teamId });
	const service = await ctx.env.DB.prepare(
		"SELECT 1 FROM services WHERE org_id = ? AND team_id = ? LIMIT 1"
	)
		.bind(ctx.orgId, teamId)
		.first();
	if (service) throw new ConflictError("This team still owns services. Move or delete them first.");
	await ctx.env.DB.batch([
		ctx.env.DB.prepare("DELETE FROM team_members WHERE org_id = ? AND team_id = ?").bind(
			ctx.orgId,
			teamId
		),
		ctx.env.DB.prepare("DELETE FROM webhooks WHERE org_id = ? AND team_id = ?").bind(
			ctx.orgId,
			teamId
		),
		ctx.env.DB.prepare("DELETE FROM teams WHERE org_id = ? AND id = ?").bind(ctx.orgId, teamId),
		audit(ctx, "team.delete", teamId, { name }),
	]);
}
