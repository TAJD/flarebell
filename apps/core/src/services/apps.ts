import type { IntegrationKeyRow, IntegrationRow, ServiceRow, TeamMemberRow } from "../db/schema";
import { DEFAULT_RULE } from "../rules-cache";
import type { ServiceCtx } from "./context";
import { isMainRule, listRules } from "./rules";
import { listTeams } from "./teams";
import { listWebhooks } from "./webhooks";

const APP_RULE_OFF = `EXISTS (SELECT 1 FROM rules r WHERE r.org_id = s.org_id AND r.service_id = s.id
	AND r.route_pattern IS NULL AND r.error_kind IS NULL AND r.enabled = 0)`;
const ROUTE_RULE_ON = `EXISTS (SELECT 1 FROM rules r WHERE r.org_id = s.org_id AND r.service_id = s.id
	AND (r.route_pattern IS NOT NULL OR r.error_kind IS NOT NULL) AND r.enabled = 1)`;

export interface AppRow {
	id: string;
	name: string;
	team: string;
	environments: string[];
	outside: boolean;
	lastHeardAt: number | null;
	alertsSomeone: boolean;
	switchedOff: boolean;
}

export async function listApps({ env, orgId }: ServiceCtx): Promise<AppRow[]> {
	const { results } = await env.DB.prepare(
		`SELECT s.id, s.name, t.name AS team, s.alert_environments_json AS environments,
			s.last_heard_at AS lastHeardAt,
			EXISTS (SELECT 1 FROM integrations i WHERE i.org_id = s.org_id AND i.service_id = s.id) AS outside,
			EXISTS (SELECT 1 FROM team_members m WHERE m.org_id = s.org_id AND m.team_id = s.team_id
				AND m.verified_at IS NOT NULL)
			OR EXISTS (SELECT 1 FROM webhooks w WHERE w.org_id = s.org_id AND w.team_id = s.team_id)
				AS alertsSomeone,
			${APP_RULE_OFF} AND NOT ${ROUTE_RULE_ON} AS switchedOff
		FROM services s JOIN teams t ON t.org_id = s.org_id AND t.id = s.team_id
		WHERE s.org_id = ? ORDER BY s.name`
	)
		.bind(orgId)
		.all<{
			id: string;
			name: string;
			team: string;
			environments: string;
			lastHeardAt: number | null;
			outside: number;
			alertsSomeone: number;
			switchedOff: number;
		}>();
	return results.map((row) => ({
		...row,
		environments: JSON.parse(row.environments) as string[],
		outside: row.outside === 1,
		alertsSomeone: row.alertsSomeone === 1,
		switchedOff: row.switchedOff === 1,
	}));
}

export async function listTeamOptions(ctx: ServiceCtx) {
	return (await listTeams(ctx)).teams.map(({ id, name }) => ({ id, name }));
}

export interface TestResult {
	recipient: string;
	status: "sent" | "failed";
	error: string | null;
}

export async function latestTest({ env, orgId }: ServiceCtx, serviceId: string) {
	const { results } = await env.DB.prepare(
		`SELECT recipient, status, error, sent_at AS sentAt FROM notifications
		WHERE org_id = ?1 AND message_id = (
			SELECT MAX(message_id) FROM notifications
			WHERE org_id = ?1 AND message_id >= ?2 AND message_id < ?3)
		ORDER BY recipient`
	)
		.bind(orgId, `test:${serviceId}:`, `test:${serviceId};`)
		.all<TestResult & { sentAt: number }>();
	return results.length ? { sentAt: results[0].sentAt, results } : null;
}

export async function getApp(ctx: ServiceCtx, serviceId: string) {
	const { env, orgId } = ctx;
	const service = await env.DB.prepare(
		`SELECT s.id, s.name, s.team_id, t.name AS team, s.alert_environments_json AS environments,
			s.privacy, s.share_messages, s.projektor_project, s.last_heard_at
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
			privacy: ServiceRow["privacy"];
			share_messages: number;
			projektor_project: string | null;
			last_heard_at: number | null;
		}>();
	if (!service) return null;
	const members = await env.DB.prepare(
		"SELECT id, email, verified_at FROM team_members WHERE org_id = ? AND team_id = ? ORDER BY email"
	)
		.bind(orgId, service.team_id)
		.all<Pick<TeamMemberRow, "id" | "email" | "verified_at">>();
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
	const { rules } = await listRules(ctx, { serviceId });
	const mainRule = rules.find(isMainRule);
	return {
		id: service.id,
		name: service.name,
		teamId: service.team_id,
		team: service.team,
		environments: JSON.parse(service.environments) as string[],
		privacy: service.privacy,
		shareMessages: service.share_messages === 1,
		projektorProject: service.projektor_project,
		webhooks: (await listWebhooks(ctx, { teamId: service.team_id })).webhooks,
		mainRule: mainRule ?? DEFAULT_RULE,
		groups: rules.length - (mainRule ? 1 : 0),
		lastHeardAt: service.last_heard_at,
		members: members.results.map((m) => ({
			id: m.id,
			email: m.email,
			confirmed: m.verified_at !== null,
		})),
		integration: integration && { ...integration, keys },
		lastTest: await latestTest(ctx, serviceId),
	};
}

export type App = NonNullable<Awaited<ReturnType<typeof getApp>>>;
