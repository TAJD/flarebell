import type { ErrorKind, PrivacyLevel } from "@flarebell/shared";

export const DEFAULT_ORG_ID = "default";

export type IncidentState = "observing" | "open" | "acked" | "resolved" | "regressed" | "expired";

export interface TeamRow {
	id: string;
	org_id: string;
	name: string;
	created_at: number;
	updated_at: number;
}

export interface TeamMemberRow {
	id: string;
	org_id: string;
	team_id: string;
	email: string;
	verified_at: number | null;
	created_at: number;
	verify_token_hash: string | null;
	verify_expires_at: number | null;
}

export interface ServiceRow {
	id: string;
	org_id: string;
	team_id: string;
	name: string;
	worker_script: string | null;
	alert_environments_json: string;
	privacy: PrivacyLevel;
	share_messages: number;
	last_heard_at: number | null;
	first_alert: string | null;
	created_at: number;
	updated_at: number;
}

export interface RuleRow {
	id: string;
	org_id: string;
	service_id: string;
	route_pattern: string | null;
	/** Null for a rule about any kind of error. */
	error_kind: ErrorKind | null;
	kind: "count";
	params_json: string;
	cooldown_min: number;
	resolve_after_min: number;
	hourly_cap: number;
	enabled: 0 | 1;
	auto_resolve: 0 | 1;
	created_at: number;
	updated_at: number;
}

export interface IntegrationRow {
	id: string;
	org_id: string;
	service_id: string;
	environment: string;
	enabled: 0 | 1;
	created_at: number;
	updated_at: number;
	client: "js" | "other" | null;
}

export interface IntegrationKeyRow {
	id: string;
	org_id: string;
	integration_id: string;
	public_key: string;
	created_at: number;
}

export interface IncidentRow {
	id: string;
	org_id: string;
	service_id: string;
	environment: string;
	fingerprint: string;
	/** Null when the app sends none, and on rows last written before it was kept. */
	app_fingerprint: string | null;
	title: string;
	/** Null for a web request, and on rows last written before it was kept. */
	error_kind: ErrorKind | null;
	state: IncidentState;
	count: number;
	/** Null on rows last written by v0.3.0 and earlier. */
	count_since_open: number | null;
	first_seen_at: number;
	last_seen_at: number;
	first_seen_version: string | null;
	sample_r2_key: string | null;
	/** The last error's, cut short. Null once the alert's error details are deleted. */
	error_message: string | null;
	/** From the alert's own rule. Null on rows last written before it was kept. */
	resolve_after_min: number | null;
	updated_at: number;
	/** Set only while resolved. Null on alerts resolved before it was kept. */
	resolved_at: number | null;
	/** Null when the alert resolved itself. */
	resolved_by: string | null;
	/** Muted until then. Null when not muted. */
	muted_until: number | null;
	/** JSON. Null unless the error was new in a version. */
	new_in_version: string | null;
	/** Null on rows last written before they were kept. */
	opened_at: number | null;
	error_name: string | null;
}

export interface IncidentHistoryRow {
	id: string;
	org_id: string;
	incident_id: string;
	kind: "open" | "regressed" | "resolved" | "note";
	/** Who wrote the note. Null unless a note. */
	actor: string | null;
	/** The note's text. Null unless a note. */
	body: string | null;
	at: number;
}

export interface DeploymentRow {
	org_id: string;
	service_id: string;
	environment: string;
	version_id: string;
	tag: string | null;
	/** When the version was made, if it said. */
	created_at: number | null;
	first_seen_at: number;
}

export interface NotificationRow {
	id: string;
	org_id: string;
	incident_id: string | null;
	message_id: string;
	recipient: string;
	transition: string;
	status: "sent" | "failed" | "capped";
	error: string | null;
	sent_at: number;
	summary_id: string | null;
	failing_since: number | null;
}

export interface AuditLogRow {
	id: string;
	org_id: string;
	actor: string;
	action: string;
	target: string;
	detail_json: string;
	at: number;
}
