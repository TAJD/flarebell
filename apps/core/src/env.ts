import type { Incident } from "./incident";
import type { QueuedEvent, QueuedNotification } from "./incident-types";
import type { TokenReplay } from "./ingest/replay";

export interface Env {
	DB: D1Database;
	KV: KVNamespace;
	SAMPLES: R2Bucket;
	INCIDENT: DurableObjectNamespace<Incident>;
	TOKEN_REPLAY: DurableObjectNamespace<TokenReplay>;
	ERROR_EVENTS: Queue<QueuedEvent>;
	NOTIFICATIONS: Queue<QueuedNotification>;
	EMAIL: SendEmail;
	INGEST_LIMIT: RateLimit;
	/** Missing on an install whose settings predate it, which limits nothing. */
	API_LIMIT?: RateLimit;
	CF_VERSION_METADATA?: WorkerVersionMetadata;
	ENVIRONMENT: string;
	/** "true" opens the alert pages to everyone, read-only. For a demo with made-up alerts. */
	PUBLIC_READ_ONLY?: string;
	PUBLIC_URL: string;
	EMAIL_FROM?: string;
	OPERATOR_EMAIL?: string;
	ACCESS_TEAM_DOMAIN?: string;
	ACCESS_AUD?: string;
	TOKEN_SIGNING_KEY?: string;
	PROJEKTOR_MCP_URL?: string;
	PROJEKTOR_TOKEN?: string;
	PROJEKTOR_ACCESS_CLIENT_ID?: string;
	PROJEKTOR_ACCESS_CLIENT_SECRET?: string;
	INCIDENT_RETENTION_DAYS?: string;
	AUDIT_RETENTION_DAYS?: string;
}
