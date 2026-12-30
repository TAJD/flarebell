import { type ErrorEvent, fingerprint, type PrivacyLevel, reduceEvent } from "@flarebell/shared";
import type { Env } from "./env";
import type { QueuedEvent } from "./incident-types";
import { getServiceConfig } from "./rules-cache";

async function appOf(env: Env, service: string): Promise<{ service: string; level: PrivacyLevel }> {
	try {
		const config = await getServiceConfig(env, service);
		// No app has this name, so the event is dropped later.
		if (!config) return { service, level: "location" };
		return { service: config.name, level: config.privacy ?? "standard" };
	} catch (err) {
		console.error("reading an app's privacy level failed", { service, err: String(err) });
		return { service, level: "location" };
	}
}

/** Every event passes through here before it is queued or stored. */
export async function prepareEvents(env: Env, events: ErrorEvent[]): Promise<QueuedEvent[]> {
	const apps = new Map(
		[...new Set(events.map(({ service }) => service))].map((s) => [s, appOf(env, s)])
	);
	return Promise.all(
		events.map(async (sent) => {
			const { service, level } = (await apps.get(sent.service)) as Awaited<
				ReturnType<typeof appOf>
			>;
			// The app can report its name in other capitals, which would group its errors apart.
			const event = { ...sent, service };
			return {
				...reduceEvent(event, level),
				// Of the whole event, so that changing the level doesn't reopen alerts.
				group: await fingerprint(event),
			};
		})
	);
}
