import type { ErrorEvent } from "@flarebell/shared";
import type { Incident } from "./incident";
import type { QueuedNotification } from "./incident-types";
import type { TokenReplay } from "./ingest/replay";

export interface Env {
	DB: D1Database;
	KV: KVNamespace;
	SAMPLES: R2Bucket;
	INCIDENT: DurableObjectNamespace<Incident>;
	TOKEN_REPLAY: DurableObjectNamespace<TokenReplay>;
	ERROR_EVENTS: Queue<ErrorEvent>;
	NOTIFICATIONS: Queue<QueuedNotification>;
	EMAIL: SendEmail;
	INGEST_LIMIT: RateLimit;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	ENVIRONMENT: string;
	PUBLIC_URL: string;
	EMAIL_FROM?: string;
	OPERATOR_EMAIL?: string;
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	TOKEN_SIGNING_KEY?: string;
	INCIDENT_RETENTION_DAYS?: string;
	AUDIT_RETENTION_DAYS?: string;
}
