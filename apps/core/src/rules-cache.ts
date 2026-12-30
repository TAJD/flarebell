import type { ErrorKind, PrivacyLevel } from "@flarebell/shared";
import { DEFAULT_ORG_ID, type RuleRow, type ServiceRow } from "./db/schema";
import type { Env } from "./env";
import type { RuleConfig } from "./incident-types";

const CACHE_TTL_SEC = 60;

export const DEFAULT_RULE = {
	count: 5,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 30,
	hourlyCap: 20,
	enabled: true,
	autoResolve: true,
} satisfies RuleConfig;

export interface ServiceConfig {
	id: string;
	orgId: string;
	name: string;
	alertEnvironments: string[];
	/** The error that took the app's first alert. Unset in settings cached before the upgrade. */
	firstAlert?: string | null;
	/** Unset in settings cached before the upgrade. */
	privacy?: PrivacyLevel;
	rules: (RuleConfig & RuleTarget)[];
}

export interface RuleTarget {
	routePattern: string | null;
	/** Unset in settings cached before the upgrade. */
	errorKind?: ErrorKind | null;
}

const cacheKey = (orgId: string, name: string) => `service:${orgId}:${name}`;

export async function getServiceConfig(
	env: Pick<Env, "DB" | "KV">,
	name: string,
	orgId = DEFAULT_ORG_ID
): Promise<ServiceConfig | null> {
	const key = cacheKey(orgId, name);
	try {
		const cached = await env.KV.get<{ config: ServiceConfig | null }>(key, "json");
		if (cached) return cached.config;
	} catch (err) {
		console.error("rules cache read failed", { err: String(err) });
	}
	const config = await loadServiceConfig(env.DB, name, orgId);
	try {
		await env.KV.put(key, JSON.stringify({ config }), { expirationTtl: CACHE_TTL_SEC });
	} catch (err) {
		console.error("rules cache write failed", { err: String(err) });
	}
	return config;
}

export async function clearServiceConfig(
	env: Pick<Env, "KV">,
	name: string,
	orgId = DEFAULT_ORG_ID
): Promise<void> {
	await env.KV.delete(cacheKey(orgId, name));
}

async function loadServiceConfig(
	db: D1Database,
	name: string,
	orgId: string
): Promise<ServiceConfig | null> {
	const service = await db
		.prepare(
			`SELECT * FROM services WHERE org_id = ?1 AND name = ?2 COLLATE NOCASE
			ORDER BY name = ?2 DESC, created_at, rowid LIMIT 1`
		)
		.bind(orgId, name)
		.first<ServiceRow>();
	if (!service) return null;
	const { results } = await db
		.prepare("SELECT * FROM rules WHERE org_id = ? AND service_id = ?")
		.bind(orgId, service.id)
		.all<RuleRow>();
	return {
		id: service.id,
		orgId,
		name: service.name,
		alertEnvironments: JSON.parse(service.alert_environments_json),
		firstAlert: service.first_alert,
		privacy: service.privacy,
		rules: results.map((row) => ({
			...(JSON.parse(row.params_json) as Pick<RuleConfig, "count" | "windowMin">),
			routePattern: row.route_pattern,
			errorKind: row.error_kind,
			cooldownMin: row.cooldown_min,
			resolveAfterMin: row.resolve_after_min,
			hourlyCap: row.hourly_cap,
			enabled: row.enabled === 1,
			autoResolve: row.auto_resolve === 1,
		})),
	};
}

function matches(rule: RuleTarget, route: string, errorKind: ErrorKind): boolean {
	const { routePattern } = rule;
	if (rule.errorKind && rule.errorKind !== errorKind) return false;
	if (routePattern === null) return true;
	return routePattern.endsWith("*")
		? route.startsWith(routePattern.slice(0, -1))
		: route === routePattern;
}

const isExact = ({ routePattern }: RuleTarget) =>
	routePattern !== null && !routePattern.endsWith("*");

/** The order rules apply in: the first that matches an error is the one it gets. */
export const compareRules = (a: RuleTarget, b: RuleTarget) =>
	Number(isExact(b)) - Number(isExact(a)) ||
	(b.routePattern?.length ?? -1) - (a.routePattern?.length ?? -1) ||
	Number(Boolean(b.errorKind)) - Number(Boolean(a.errorKind));

export function pickRule(config: ServiceConfig, route: string, errorKind: ErrorKind): RuleConfig {
	const [best] = config.rules.filter((rule) => matches(rule, route, errorKind)).sort(compareRules);
	if (!best) return DEFAULT_RULE;
	const { routePattern: _, errorKind: __, ...rule } = best;
	return rule;
}
