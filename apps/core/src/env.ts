import type { ErrorEvent } from "@flarebell/shared";
import type { Incident } from "./incident";
import type { QueuedNotification } from "./incident-types";

export interface Env {
	DB: D1Database;
	KV: KVNamespace;
	SAMPLES: R2Bucket;
	INCIDENT: DurableObjectNamespace<Incident>;
	ERROR_EVENTS: Queue<ErrorEvent>;
	NOTIFICATIONS: Queue<QueuedNotification>;
	EMAIL: SendEmail;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	ENVIRONMENT: string;
	PUBLIC_URL: string;
	EMAIL_FROM?: string;
	OPERATOR_EMAIL?: string;
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
}
