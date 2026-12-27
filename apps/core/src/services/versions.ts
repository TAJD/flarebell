// The versions of each app, learned from the errors they send.

import type { Env } from "../env";
import type { KnownVersion, QueuedEvent } from "../incident-types";
import { errorTime } from "../lifecycle";
import { reportSelf } from "../notifier/self";

const MAX_VERSIONS = 200;

// What D1 holds, for each app and environment. Null for a version past the limit.
const memory = new Map<string, Map<string, KnownVersion | null>>();

interface App {
	orgId: string;
	id: string;
	name: string;
}

/** When a version was made, if it says so and isn't in the future. */
export function createdAt(timestamp: string | undefined, at: number): number | undefined {
	const seconds = Math.floor(Date.parse(timestamp ?? "") / 1000);
	return seconds <= at ? seconds : undefined;
}

function sentIn(events: QueuedEvent[], service: string, environment: string, at: number) {
	const sent = new Map<string, KnownVersion>();
	for (const event of events) {
		const { version } = event;
		if (!version?.id || event.service !== service || event.environment !== environment) continue;
		const heardAt = errorTime(event.timestamp, at);
		const known = sent.get(version.id);
		if (known) known.heardAt = Math.min(known.heardAt, heardAt);
		else {
			const { id, tag, timestamp } = version;
			sent.set(id, { id, tag, createdAt: createdAt(timestamp, at), heardAt });
		}
	}
	return [...sent.values()];
}

async function knownVersions(
	env: Env,
	app: App,
	environment: string,
	sent: KnownVersion[]
): Promise<KnownVersion[] | undefined> {
	if (sent.length === 0) return [];
	const key = JSON.stringify([app.orgId, app.id, environment]);
	let known = memory.get(key);
	if (!known || sent.some(({ id }) => !known?.has(id))) {
		try {
			const [, found] = await env.DB.batch<{
				version_id: string;
				tag: string | null;
				created_at: number | null;
				first_seen_at: number;
			}>([
				env.DB.prepare(
					`INSERT INTO deployments (org_id, service_id, environment, version_id, tag, created_at, first_seen_at)
					SELECT ?1, ?2, ?3, json_extract(value, '$.id'), json_extract(value, '$.tag'),
						json_extract(value, '$.createdAt'), json_extract(value, '$.heardAt')
					FROM json_each(?4)
					WHERE EXISTS (SELECT 1 FROM services WHERE org_id = ?1 AND id = ?2)
						AND NOT EXISTS (SELECT 1 FROM deployments d WHERE d.org_id = ?1 AND d.service_id = ?2
						AND d.environment = ?3 AND d.version_id = json_extract(value, '$.id'))
					LIMIT MAX(0, ${MAX_VERSIONS} - (SELECT COUNT(*) FROM deployments
						WHERE org_id = ?1 AND service_id = ?2 AND environment = ?3))
					ON CONFLICT DO NOTHING`
				).bind(app.orgId, app.id, environment, JSON.stringify(sent)),
				env.DB.prepare(
					`SELECT version_id, tag, created_at, first_seen_at FROM deployments
					WHERE org_id = ? AND service_id = ? AND environment = ?`
				).bind(app.orgId, app.id, environment),
			]);
			known = new Map(
				found.results.map((row) => [
					row.version_id,
					{
						id: row.version_id,
						tag: row.tag ?? undefined,
						createdAt: row.created_at ?? undefined,
						heardAt: row.first_seen_at,
					},
				])
			);
			for (const { id } of sent) if (!known.has(id)) known.set(id, null);
			memory.set(key, known);
		} catch (err) {
			await reportSelf(env, "consumer", err);
			return;
		}
	}
	return [...known.values()].filter((version) => version !== null);
}

/** For one batch of events: asks once for each app and environment. */
export function versionLookup(env: Env, events: QueuedEvent[], at: number) {
	const asked = new Map<string, Promise<KnownVersion[] | undefined>>();
	return (app: App, environment: string) => {
		const key = JSON.stringify([app.id, environment]);
		let answer = asked.get(key);
		if (!answer) {
			const sent = sentIn(events, app.name, environment, at);
			answer = knownVersions(env, app, environment, sent);
			asked.set(key, answer);
		}
		return answer;
	};
}
