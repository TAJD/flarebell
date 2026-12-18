import type { Env } from "../env";

const CACHE_TTL_SEC = 60;

export interface IntegrationState {
	enabled: boolean;
	environment: string;
	serviceName: string;
	keyIds: string[];
}

interface Row {
	enabled: number;
	environment: string;
	service_name: string;
}

const cacheKey = (orgId: string, integrationId: string) => `integration:${orgId}:${integrationId}`;

export async function cachedIntegrationState(
	env: Pick<Env, "KV">,
	orgId: string,
	integrationId: string
): Promise<IntegrationState | null> {
	try {
		return await env.KV.get<IntegrationState>(cacheKey(orgId, integrationId), "json");
	} catch (err) {
		console.error("integration cache read failed", { err: String(err) });
		return null;
	}
}

export async function loadIntegrationState(
	env: Pick<Env, "DB" | "KV">,
	orgId: string,
	integrationId: string
): Promise<IntegrationState | null> {
	const { DB } = env;
	const [integration, keys] = await DB.batch([
		DB.prepare(
			`SELECT i.enabled, i.environment, s.name AS service_name
			FROM integrations i JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
			WHERE i.org_id = ? AND i.id = ?`
		).bind(orgId, integrationId),
		DB.prepare("SELECT id FROM integration_keys WHERE org_id = ? AND integration_id = ?").bind(
			orgId,
			integrationId
		),
	]);
	const row = integration.results[0] as Row | undefined;
	if (!row) return null;
	const state = {
		enabled: row.enabled === 1,
		environment: row.environment,
		serviceName: row.service_name,
		keyIds: (keys.results as { id: string }[]).map(({ id }) => id),
	};
	try {
		await env.KV.put(cacheKey(orgId, integrationId), JSON.stringify(state), {
			expirationTtl: CACHE_TTL_SEC,
		});
	} catch (err) {
		console.error("integration cache write failed", { err: String(err) });
	}
	return state;
}

export async function clearIntegrationStates(
	env: Pick<Env, "KV">,
	orgId: string,
	integrationIds: string[]
): Promise<void> {
	await Promise.all(integrationIds.map((id) => env.KV.delete(cacheKey(orgId, id))));
}

export async function integrationIdsOf(
	db: D1Database,
	orgId: string,
	serviceId: string
): Promise<string[]> {
	const { results } = await db
		.prepare("SELECT id FROM integrations WHERE org_id = ? AND service_id = ?")
		.bind(orgId, serviceId)
		.all<{ id: string }>();
	return results.map(({ id }) => id);
}
