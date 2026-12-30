import type { z } from "zod";
import { NAMES_SHOWN } from "../name-list";
import type { ServiceCtx } from "./context";
import { teamPeople } from "./members";
import { getTeam, type TeamId } from "./teams";
import { listWebhooks } from "./webhooks";

/** How many rows a page lists. The admin API has them all. */
export const PAGE_LIMIT = 500;

export interface TeamSummary {
	id: string;
	name: string;
	/** How many people get its alerts, so not those who still have to confirm. */
	alerted: number;
	hasWebhook: boolean;
	appCount: number;
	/** The first few by name. */
	apps: string[];
}

export async function listTeamSummaries({ env, orgId }: ServiceCtx): Promise<TeamSummary[]> {
	const { results } = await env.DB.prepare(
		`SELECT t.id, t.name,
			(SELECT COUNT(*) FROM team_members m WHERE m.org_id = t.org_id AND m.team_id = t.id
				AND m.verified_at IS NOT NULL) AS alerted,
			EXISTS (SELECT 1 FROM webhooks w WHERE w.org_id = t.org_id AND w.team_id = t.id) AS hasWebhook,
			(SELECT COUNT(*) FROM services s WHERE s.org_id = t.org_id AND s.team_id = t.id) AS appCount,
			(SELECT json_group_array(name) FROM (SELECT s.name FROM services s
				WHERE s.org_id = t.org_id AND s.team_id = t.id ORDER BY s.name LIMIT ${NAMES_SHOWN})) AS apps
		FROM teams t WHERE t.org_id = ? ORDER BY t.name LIMIT ${PAGE_LIMIT}`
	)
		.bind(orgId)
		.all<Omit<TeamSummary, "hasWebhook" | "apps"> & { hasWebhook: number; apps: string }>();
	return results.map((team) => ({
		...team,
		hasWebhook: team.hasWebhook === 1,
		apps: JSON.parse(team.apps) as string[],
	}));
}

export async function getTeamDetails(ctx: ServiceCtx, { teamId }: z.output<typeof TeamId>) {
	const { id, name } = await getTeam(ctx, { teamId });
	const { results: apps } = await ctx.env.DB.prepare(
		`SELECT id, name FROM services WHERE org_id = ? AND team_id = ? ORDER BY name LIMIT ${PAGE_LIMIT}`
	)
		.bind(ctx.orgId, teamId)
		.all<{ id: string; name: string }>();
	const { webhooks } = await listWebhooks(ctx, { teamId });
	return {
		id,
		name,
		apps,
		people: await teamPeople(ctx, teamId, PAGE_LIMIT),
		hasWebhook: webhooks.length > 0,
	};
}

export type TeamDetails = Awaited<ReturnType<typeof getTeamDetails>>;
