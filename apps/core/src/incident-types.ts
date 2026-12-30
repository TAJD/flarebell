import type { ErrorEvent, ErrorInfo, ErrorKind } from "@flarebell/shared";
import type { IncidentState } from "./db/schema";

export const incidentName = (
	orgId: string,
	serviceId: string,
	environment: string,
	fingerprint: string
) => [orgId, serviceId, environment, fingerprint].join(":");

export interface RuleConfig {
	count: number;
	windowMin: number;
	cooldownMin: number;
	resolveAfterMin: number;
	/** Missing on alerts and cached settings from before it existed, which means on. */
	autoResolve?: boolean;
	hourlyCap: number;
	enabled: boolean;
}

export interface IncidentIdentity {
	orgId: string;
	serviceId: string;
	serviceName: string;
	environment: string;
	fingerprint: string;
	/** The app's own, as sent. `fingerprint` is a hash, which the app can't look up. */
	appFingerprint?: string;
	/** Missing means a web request. */
	errorKind?: ErrorKind;
	title: string;
}

export interface Version {
	id: string;
	tag?: string;
}

/** What says which of two versions is older. */
export interface VersionAge {
	id: string;
	createdAt?: number;
	/** When its first error happened. Missing on a version that isn't recorded. */
	heardAt?: number;
}

export interface KnownVersion extends VersionAge {
	tag?: string;
	heardAt: number;
}

/** The version an error was new in, and when the error was first seen. */
export interface NewInVersion extends KnownVersion {
	errorAt: number;
}

export type QueuedEvent = Omit<ErrorEvent, "errorKind"> & {
	/** Missing on messages queued before the upgrade. */
	errorKind?: ErrorKind;
	/** The fingerprint, set by Flarebell. Missing on messages queued before the upgrade. */
	group?: string;
};

export interface IncidentEvent {
	count: number;
	timestamp: number;
	version?: Version;
	error?: ErrorInfo;
}

export interface RecordInput {
	incident: IncidentIdentity;
	/** Picks the rule again while the alert is open. */
	route?: string;
	rule: RuleConfig;
	muted: boolean;
	/** The app's first error ever, which opens an alert without waiting for the rule. */
	firstError?: boolean;
	events: IncidentEvent[];
	/** Kept only if this is the first the alert hears of the error. */
	newInVersion?: NewInVersion;
	/** The versions these events came from. */
	versions?: VersionAge[];
}

export interface RecordResult {
	incidentId: string;
	state: IncidentState;
	needsSample: boolean;
}

export type Transition = "open" | "still_firing" | "still_open" | "resolved" | "regressed";

export interface NotificationMessage {
	id: string;
	transition: Transition;
	at: number;
	incident: IncidentIdentity & {
		id: string;
		count: number;
		since: number;
		firstSeenAt: number;
		lastSeenAt: number;
		firstSeenVersion?: Version;
		newInVersion?: NewInVersion;
		error?: ErrorInfo;
	};
	hourlyCap: number;
	/** The rule from now on, if the alert only opened because this is the app's first error. */
	firstError?: Pick<RuleConfig, "count" | "windowMin">;
	reminder?: {
		nextInMin: number;
		acked?: { by?: string; at?: number };
		/** Set instead of another quiet reminder: the alert resolves itself first. */
		resolvesAt?: number;
	};
}

export interface SummaryMessage {
	id: string;
	transition: "summary";
	orgId: string;
	recipient: string;
}

export type QueuedNotification = NotificationMessage | SummaryMessage;

export type WebhookEventType =
	| "alert.opened"
	| "alert.still_failing"
	| "alert.still_open"
	| "alert.reopened"
	| "alert.acknowledged"
	| "alert.resolved";
