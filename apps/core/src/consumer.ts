import { fingerprint, routeTemplate } from "@flarebell/shared";
import { retryDelaySec } from "./backoff";
import { DEFAULT_ORG_ID } from "./db/schema";
import type { Env } from "./env";
import { incidentName, type QueuedEvent, type VersionAge } from "./incident-types";
import { newVersionMark } from "./lifecycle";
import { reportSelf } from "./notifier/self";
import { getServiceConfig, pickRule, type ServiceConfig } from "./rules-cache";
import { claimFirstAlert, markHeard, noteUnregistered } from "./services/activity";
import { createdAt, versionLookup } from "./services/versions";
import { errorTitle } from "./title";

const SAMPLE_RATE = 0.01;

interface Group {
	service: string;
	environment: string;
	fingerprint: string;
	events: QueuedEvent[];
	indexes: number[];
}

export async function consumeErrorEvents(
	batch: MessageBatch<QueuedEvent>,
	env: Env
): Promise<void> {
	const recorded = await recordEvents(
		env,
		batch.messages.map((m) => m.body)
	);
	batch.messages.forEach((message, i) => {
		if (recorded[i]) message.ack();
		else message.retry({ delaySeconds: retryDelaySec(message.attempts) });
	});
}

export async function recordEvents(env: Env, events: QueuedEvent[]): Promise<boolean[]> {
	const recorded = events.map(() => false);
	const groups = await groupEvents(events);
	const heard = new Map<string, string>();
	const dropped = new Map<string, number>();
	const at = Math.floor(Date.now() / 1000);
	const versionsOf = versionLookup(env, events, at);
	const isFirst = firstErrorLookup(env);
	await Promise.all(
		groups.map(async (group) => {
			try {
				const config = await recordGroup(env, group, versionsOf, isFirst, at);
				for (const i of group.indexes) recorded[i] = true;
				if (config) heard.set(config.id, config.orgId);
				else {
					const errors = group.events.reduce((sum, { count }) => sum + count, 0);
					dropped.set(group.service, (dropped.get(group.service) ?? 0) + errors);
				}
			} catch (err) {
				await reportSelf(env, "consumer", err);
			}
		})
	);
	await Promise.all([
		...[...heard].map(([serviceId, orgId]) => markHeard(env, orgId, serviceId)),
		noteUnregistered(env, DEFAULT_ORG_ID, dropped),
	]);
	return recorded;
}

async function groupEvents(events: QueuedEvent[]): Promise<Group[]> {
	const fingerprints = await Promise.all(events.map((event) => event.group ?? fingerprint(event)));
	const groups = new Map<string, Group>();
	events.forEach((event, i) => {
		const { service, environment } = event;
		const key = JSON.stringify([service, environment, fingerprints[i]]);
		const group = groups.get(key) ?? {
			service,
			environment,
			fingerprint: fingerprints[i],
			events: [],
			indexes: [],
		};
		group.events.push(event);
		group.indexes.push(i);
		groups.set(key, group);
	});
	return [...groups.values()];
}

/** Whether a group holds the first error its app ever reported. Asks D1 at most once per app. */
function firstErrorLookup(env: Env) {
	const claims = new Map<string, Promise<string | null>>();
	return async (config: ServiceConfig, group: Group): Promise<boolean> => {
		// With its time, so that a retry is still the first and the same error next month isn't.
		const names = group.events.map(
			({ timestamp }) => `${group.environment}:${group.fingerprint}:${timestamp}`
		);
		let first = config.firstAlert;
		if (!first) {
			const claim =
				claims.get(config.id) ?? claimFirstAlert(env, config.orgId, config.id, names[0]);
			claims.set(config.id, claim);
			first = await claim;
		}
		return names.some((name) => name === first);
	};
}

async function recordGroup(
	env: Env,
	group: Group,
	versionsOf: ReturnType<typeof versionLookup>,
	isFirst: ReturnType<typeof firstErrorLookup>,
	at: number
): Promise<ServiceConfig | null> {
	const config = await getServiceConfig(env, group.service);
	if (!config) {
		console.warn("dropped events for an unregistered service", { service: group.service });
		return null;
	}
	const [first] = group.events;
	const route = routeTemplate(first);
	const incident = env.INCIDENT.getByName(
		incidentName(config.orgId, config.id, group.environment, group.fingerprint)
	);
	const known = (await versionsOf(config, group.environment)) ?? [];
	const versions = group.events.flatMap(({ version }): VersionAge[] => {
		if (!version?.id) return [];
		const found = known.find(({ id }) => id === version.id);
		return [found ?? { id: version.id, createdAt: createdAt(version.timestamp, at) }];
	});
	const rule = pickRule(config, route, first.errorKind ?? "request");
	const muted = !config.alertEnvironments.includes(group.environment);
	const result = await incident.record({
		incident: {
			orgId: config.orgId,
			serviceId: config.id,
			serviceName: config.name,
			environment: group.environment,
			fingerprint: group.fingerprint,
			appFingerprint: first.fingerprint,
			errorKind: first.errorKind === "request" ? undefined : first.errorKind,
			title: errorTitle(first, route),
		},
		route,
		rule,
		muted,
		firstError: !muted && rule.enabled && (await isFirst(config, group)),
		events: group.events.map(({ count, timestamp, version, error }) => ({
			count,
			timestamp,
			version,
			error,
		})),
		newInVersion: newVersionMark(group.events, known, at),
		versions,
	});
	try {
		const key = await saveSamples(env, config, group, result.needsSample);
		if (key) await incident.attachSample(key);
	} catch (err) {
		console.error("saving a sample failed", { service: group.service, err: String(err) });
	}
	return config;
}

async function saveSamples(
	env: Env,
	config: ServiceConfig,
	group: Group,
	needsSample: boolean
): Promise<string | undefined> {
	const prefix = [config.orgId, config.id, group.environment, group.fingerprint].join("/");
	const save = async ({ group: _, ...event }: QueuedEvent) => {
		const key = `${prefix}/${event.timestamp}-${crypto.randomUUID()}.json`;
		await env.SAMPLES.put(key, JSON.stringify(event), {
			httpMetadata: { contentType: "application/json" },
		});
		return key;
	};
	const rest = needsSample ? group.events.slice(1) : group.events;
	const [key] = await Promise.all([
		needsSample ? save(group.events[0]) : undefined,
		...rest.filter(() => Math.random() < SAMPLE_RATE).map(save),
	]);
	return key;
}
