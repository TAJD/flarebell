import { type ErrorEvent, fingerprint, routeTemplate } from "@flarebell/shared";
import type { Env } from "./env";
import { incidentName } from "./incident-types";
import { reportSelf } from "./notifier/self";
import { getServiceConfig, pickRule, type ServiceConfig } from "./rules-cache";

const SAMPLE_RATE = 0.01;

interface Group {
	service: string;
	environment: string;
	fingerprint: string;
	events: ErrorEvent[];
	indexes: number[];
}

export async function consumeErrorEvents(batch: MessageBatch<ErrorEvent>, env: Env): Promise<void> {
	const recorded = await recordEvents(
		env,
		batch.messages.map((m) => m.body)
	);
	batch.messages.forEach((message, i) => {
		if (recorded[i]) message.ack();
		else message.retry();
	});
}

export async function recordEvents(env: Env, events: ErrorEvent[]): Promise<boolean[]> {
	const recorded = events.map(() => false);
	const groups = await groupEvents(events);
	await Promise.all(
		groups.map(async (group) => {
			try {
				await recordGroup(env, group);
				for (const i of group.indexes) recorded[i] = true;
			} catch (err) {
				await reportSelf(env, "consumer", err);
			}
		})
	);
	return recorded;
}

async function groupEvents(events: ErrorEvent[]): Promise<Group[]> {
	const fingerprints = await Promise.all(events.map((event) => fingerprint(event)));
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

async function recordGroup(env: Env, group: Group): Promise<void> {
	const config = await getServiceConfig(env, group.service);
	if (!config) {
		console.warn("dropped events for an unregistered service", { service: group.service });
		return;
	}
	const [first] = group.events;
	const route = routeTemplate(first);
	const incident = env.INCIDENT.getByName(
		incidentName(config.orgId, config.id, group.environment, group.fingerprint)
	);
	const result = await incident.record({
		incident: {
			orgId: config.orgId,
			serviceId: config.id,
			serviceName: config.name,
			environment: group.environment,
			fingerprint: group.fingerprint,
			title: `${first.error?.name ?? first.status} in ${first.method} ${route}`,
		},
		rule: pickRule(config, route),
		muted: !config.alertEnvironments.includes(group.environment),
		events: group.events.map(({ count, timestamp, version, error }) => ({
			count,
			timestamp,
			version,
			error,
		})),
	});
	try {
		const key = await saveSamples(env, config, group, result.needsSample);
		if (key) await incident.attachSample(key);
	} catch (err) {
		console.error("saving a sample failed", { service: group.service, err: String(err) });
	}
}

async function saveSamples(
	env: Env,
	config: ServiceConfig,
	group: Group,
	needsSample: boolean
): Promise<string | undefined> {
	const prefix = [config.orgId, config.id, group.environment, group.fingerprint].join("/");
	const save = async (event: ErrorEvent) => {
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
