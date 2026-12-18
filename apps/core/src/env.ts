import type { Incident } from "./incident";

export interface Env {
	DB: D1Database;
	KV: KVNamespace;
	SAMPLES: R2Bucket;
	INCIDENT: DurableObjectNamespace<Incident>;
	ERROR_EVENTS: Queue;
	NOTIFICATIONS: Queue;
	EMAIL: SendEmail;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	ENVIRONMENT: string;
}
