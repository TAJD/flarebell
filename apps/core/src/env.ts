import type { ErrorEvent } from "@flarebell/shared";
import type { Incident } from "./incident";
import type { NotificationMessage } from "./incident-types";

export interface Env {
	DB: D1Database;
	KV: KVNamespace;
	SAMPLES: R2Bucket;
	INCIDENT: DurableObjectNamespace<Incident>;
	ERROR_EVENTS: Queue<ErrorEvent>;
	NOTIFICATIONS: Queue<NotificationMessage>;
	EMAIL: SendEmail;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	ENVIRONMENT: string;
}
