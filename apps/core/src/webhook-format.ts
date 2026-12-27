// The JSON a webhook is sent. Receivers are written against it: a change that would break one
// needs a new `data.version`.

import type { ErrorKind } from "@flarebell/shared";
import type { IncidentState } from "./db/schema";
import type { WebhookEventType } from "./incident-types";

export interface WebhookAlert {
	id: string;
	title: string;
	state: IncidentState;
	kind: ErrorKind;
	app: { id: string; name: string };
	environment: string;
	fingerprint: string;
	count: number;
	openedAt?: number;
	firstSeenAt: number;
	lastSeenAt: number;
	firstSeenVersion?: { id: string; tag?: string };
	newInVersion?: { id: string; tag?: string };
	error?: { name: string; message: string };
}

const iso = (seconds: number | undefined) =>
	seconds ? new Date(seconds * 1000).toISOString() : null;

const statusOf = (state: IncidentState) =>
	state === "resolved" ? "resolved" : state === "acked" ? "acknowledged" : "open";

/** The alert as a webhook and the API give it. */
export function alertObject(
	alert: WebhookAlert,
	{ publicUrl, withMessage }: { publicUrl: string; withMessage: boolean }
) {
	const { error, firstSeenVersion: version, newInVersion } = alert;
	return {
		id: alert.id,
		url: new URL(`/admin/alerts/${encodeURIComponent(alert.id)}`, publicUrl).href,
		title: alert.title,
		status: statusOf(alert.state),
		kind: alert.kind,
		app: alert.app,
		environment: alert.environment,
		fingerprint: alert.fingerprint,
		count: alert.count,
		opened_at: iso(alert.openedAt),
		first_seen_at: iso(alert.firstSeenAt),
		last_seen_at: iso(alert.lastSeenAt),
		first_seen_version: version ? version.tag || version.id : null,
		new_in_version: newInVersion ? newInVersion.tag || newInVersion.id : null,
		error: error
			? {
					name: error.name,
					// The message is whatever the app threw, which a visitor may have written.
					...(withMessage ? { message: error.message, untrusted: true } : {}),
				}
			: null,
	};
}

export function webhookBody(
	type: WebhookEventType | "alert.test",
	at: number,
	alert: WebhookAlert,
	how: { publicUrl: string; withMessage: boolean }
): string {
	return JSON.stringify({
		type,
		timestamp: iso(at),
		data: { version: 1, alert: alertObject(alert, how) },
	});
}
