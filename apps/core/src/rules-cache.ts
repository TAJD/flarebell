import type { PrivacyLevel } from "@flarebell/shared";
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
	/** Unset in settings cached before the upgrade. */
	privacy?: PrivacyLevel;
	rules: (RuleConfig & { routePattern: string | null })[];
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
		.prepare("SELECT * FROM services WHERE org_id = ? AND name = ?")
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
		privacy: service.privacy,
		rules: results.map((row) => ({
			...(JSON.parse(row.params_json) as Pick<RuleConfig, "count" | "windowMin">),
			routePattern: row.route_pattern,
			cooldownMin: row.cooldown_min,
			resolveAfterMin: row.resolve_after_min,
			hourlyCap: row.hourly_cap,
			enabled: row.enabled === 1,
			autoResolve: row.auto_resolve === 1,
		})),
	};
}

function matches(pattern: string, route: string): boolean {
	return pattern.endsWith("*") ? route.startsWith(pattern.slice(0, -1)) : route === pattern;
}

export function pickRule(config: ServiceConfig, route: string): RuleConfig {
	const specificity = (pattern: string | null) =>
		pattern === route ? Infinity : (pattern?.length ?? -1);
	const [best] = config.rules
		.filter((rule) => rule.routePattern === null || matches(rule.routePattern, route))
		.sort((a, b) => specificity(b.routePattern) - specificity(a.routePattern));
	if (!best) return DEFAULT_RULE;
	const { routePattern: _, ...rule } = best;
	return rule;
}
