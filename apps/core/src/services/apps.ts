import type { IntegrationKeyRow, IntegrationRow, TeamMemberRow } from "../db/schema";
import { DEFAULT_RULE } from "../rules-cache";
import type { ServiceCtx } from "./context";
import { listTeams } from "./teams";

export interface AppRow {
	id: string;
	name: string;
	team: string;
	environments: string[];
	outside: boolean;
}

export async function listApps({ env, orgId }: ServiceCtx): Promise<AppRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT s.id, s.name, t.name AS team, s.alert_environments_json AS environments,
			EXISTS (SELECT 1 FROM integrations i WHERE i.org_id = s.org_id AND i.service_id = s.id) AS outside
		FROM services s JOIN teams t ON t.org_id = s.org_id AND t.id = s.team_id
		WHERE s.org_id = ? ORDER BY s.name`
	)
		.bind(orgId)
		.all<{ id: string; name: string; team: string; environments: string; outside: number }>();
	return results.map((row) => ({
		...row,
		environments: JSON.parse(row.environments) as string[],
		outside: row.outside === 1,
	}));
}

export async function listTeamOptions(ctx: ServiceCtx) {
	return (await listTeams(ctx)).teams.map(({ id, name }) => ({ id, name }));
}

export async function getApp({ env, orgId }: ServiceCtx, serviceId: string) {
	const service = await env.DB.prepare(
		`SELECT s.id, s.name, s.team_id, t.name AS team, s.alert_environments_json AS environments,
			(SELECT r.params_json FROM rules r WHERE r.org_id = s.org_id AND r.service_id = s.id
				AND r.enabled = 1 AND r.route_pattern IS NULL) AS rule
		FROM services s JOIN teams t ON t.org_id = s.org_id AND t.id = s.team_id
		WHERE s.org_id = ? AND s.id = ?`
	)
		.bind(orgId, serviceId)
		.first<{
			id: string;
			name: string;
			team_id: string;
			team: string;
			environments: string;
			rule: string | null;
		}>();
	if (!service) return null;
	const members = await env.DB.prepare(
		"SELECT email, verified_at FROM team_members WHERE org_id = ? AND team_id = ? ORDER BY email"
	)
		.bind(orgId, service.team_id)
		.all<Pick<TeamMemberRow, "email" | "verified_at">>();
	const integration = await env.DB.prepare(
		"SELECT id FROM integrations WHERE org_id = ? AND service_id = ? ORDER BY created_at, rowid LIMIT 1"
	)
		.bind(orgId, serviceId)
		.first<Pick<IntegrationRow, "id">>();
	const keys = integration
		? (
				await env.DB.prepare(
					"SELECT id, created_at FROM integration_keys WHERE org_id = ? AND integration_id = ? ORDER BY created_at, rowid"
				)
					.bind(orgId, integration.id)
					.all<Pick<IntegrationKeyRow, "id" | "created_at">>()
			).results
		: [];
	return {
		id: service.id,
		name: service.name,
		team: service.team,
		environments: JSON.parse(service.environments) as string[],
		alertAfter: service.rule
			? (JSON.parse(service.rule) as { count: number; windowMin: number })
			: { count: DEFAULT_RULE.count, windowMin: DEFAULT_RULE.windowMin },
		members: members.results.map((m) => ({ email: m.email, confirmed: m.verified_at !== null })),
		integration: integration && { ...integration, keys },
	};
}

export type App = NonNullable<Awaited<ReturnType<typeof getApp>>>;
