import { type ErrorEvent, fingerprint, type PrivacyLevel, reduceEvent } from "@flarebell/shared";
import type { Env } from "./env";
import type { QueuedEvent } from "./incident-types";
import { getServiceConfig } from "./rules-cache";

async function levelOf(env: Env, service: string): Promise<PrivacyLevel> {
	try {
		const config = await getServiceConfig(env, service);
		// No app has this name, so the event is dropped later.
		if (!config) return "location";
		return config.privacy ?? "standard";
	} catch (err) {
		console.error("reading an app's privacy level failed", { service, err: String(err) });
		return "location";
	}
}

/** Every event passes through here before it is queued or stored. */
export async function prepareEvents(env: Env, events: ErrorEvent[]): Promise<QueuedEvent[]> {
	const levels = new Map(
		[...new Set(events.map(({ service }) => service))].map((s) => [s, levelOf(env, s)])
	);
	return Promise.all(
		events.map(async (event) => ({
			...reduceEvent(event, (await levels.get(event.service)) as PrivacyLevel),
			// Of the whole event, so that changing the level doesn't reopen alerts.
			group: await fingerprint(event),
		}))
	);
}
