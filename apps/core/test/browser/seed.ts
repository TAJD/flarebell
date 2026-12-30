import type { TestHarness } from "wrangler";
import type { IncidentState } from "../../src/db/schema";
import type { Env } from "../../src/env";
import { HOOKS } from "./fixtures";

/** Long and unbroken, so that the page scan proves it wraps. */
export const LONG_NAME = `Shop.Workers.${"ReconcileEveryOpenOrder".repeat(8)}`;

export const LONG_HOOK = `OnCall${"EscalationRota".repeat(6)}`;

export const VERIFY = { pending: "a".repeat(64), confirmed: "b".repeat(64) };

/** One incident for every state, so that a new state can't be added without appearing here. */
export const ALERTS: Record<IncidentState, string> = {
	open: "TypeError in GET /orders/:id",
	regressed: "500 from POST /checkout",
	acked: "TimeoutError in GET /search",
	resolved: "RangeError in job ReportWorker",
	observing: "Error in GET /observing",
	expired: "Error in GET /expired",
};

async function sha256(value: string): Promise<string> {
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

export const LONG_KEY_NAME = `Agent.${"NightlyTriage".repeat(3)}`;

export const MUTED = {
	"muted-week": "Error in GET /harmless-shutdown",
	"muted-forever": "Error in job NightlyNoise",
};

export async function seed(server: TestHarness): Promise<void> {
	const { DB, SAMPLES } = await server.getWorker<Env>().getEnv();
	const now = Math.floor(Date.now() / 1000);
	const insert = (table: string, row: Record<string, string | number | null>) => {
		const columns = Object.keys(row);
		return DB.prepare(
			`INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`
		).bind(...Object.values(row));
	};
	const stamps = { org_id: "default", created_at: now - 9000, updated_at: now - 9000 };

	const team = (id: string, name: string) => insert("teams", { id, name, ...stamps });
	const member = async (
		id: string,
		teamId: string,
		email: string,
		verified: boolean,
		token?: string
	) =>
		insert("team_members", {
			id,
			org_id: "default",
			team_id: teamId,
			email,
			verified_at: verified ? now - 8000 : null,
			created_at: now - 9000,
			verify_token_hash: token ? await sha256(token) : null,
			verify_expires_at: token ? now + 3600 : null,
		});
	const app = (id: string, teamId: string, heard: number | null = null) =>
		insert("services", { id, team_id: teamId, name: id, last_heard_at: heard, ...stamps });
	const integration = (id: string, serviceId: string) =>
		insert("integrations", { id, service_id: serviceId, environment: "production", ...stamps });
	const key = (id: string, integrationId: string) =>
		insert("integration_keys", {
			id,
			org_id: "default",
			integration_id: integrationId,
			public_key: id,
			created_at: now - 8000,
		});

	const incident = (
		state: IncidentState,
		{
			service = "my-api",
			environment = "production",
			sample = null as string | null,
			sinceOpen = null as number | null,
			resolvedBy = null as string | null,
			appFingerprint = null as string | null,
			message = null as string | null,
			quietFor = 60,
			errorKind = null as string | null,
			newInVersion = null as string | null,
		} = {}
	) =>
		insert("incidents", {
			id: state,
			org_id: "default",
			service_id: service,
			environment,
			fingerprint: state,
			app_fingerprint: appFingerprint,
			title: ALERTS[state],
			error_kind: errorKind,
			state,
			count: 1234,
			count_since_open: sinceOpen,
			resolved_at: resolvedBy && now - 60,
			resolved_by: resolvedBy,
			first_seen_at: now - 7200,
			last_seen_at: now - quietFor,
			error_message: message,
			first_seen_version: "v1.2.3",
			new_in_version: newInVersion,
			sample_r2_key: sample,
			updated_at: now,
		});

	const email = (
		id: string,
		incidentId: string | null,
		status: "sent" | "failed" | "capped",
		extra: Record<string, string | number> = {}
	) =>
		insert("notifications", {
			id,
			org_id: "default",
			incident_id: incidentId,
			message_id: id,
			recipient: "oncall@example.com",
			transition: "open",
			status,
			sent_at: now - 3600,
			...extra,
		});

	const history = (
		id: string,
		kind: "open" | "resolved" | "regressed" | "note",
		ago: number,
		body: string | null = null
	) =>
		insert("incident_history", {
			id,
			org_id: "default",
			incident_id: "open",
			kind,
			actor: body && "a-rather-long-name@engineering.example.com",
			body,
			at: now - ago,
		});

	const webhook = (
		id: string,
		name: string,
		path: string,
		result: Record<string, string | number>
	) =>
		insert("webhooks", {
			id,
			org_id: "default",
			team_id: "platform",
			name,
			url: `${HOOKS}${path}`,
			secret: "whsec_c2VjcmV0",
			created_at: now - 9000,
			...result,
		});

	const delivery = (id: string, messageId: string, type: string, name: string, error?: string) =>
		insert("webhook_deliveries", {
			id,
			org_id: "default",
			incident_id: "open",
			webhook_id: name,
			webhook_name: name,
			message_id: messageId,
			type,
			status: error ? "retrying" : "delivered",
			error: error ?? null,
			at: now - 3500,
		});

	const handoff = insert("handoffs", {
		id: "h1",
		org_id: "default",
		incident_id: "regressed",
		service_id: "my-shop",
		project: "FB",
		status: "filed",
		attempts: 1,
		started_at: now - 9000,
		created_at: now - 9000,
		ref: "FB-7",
		comment_error: "Projektor answered 500",
	});

	await DB.batch([
		handoff,
		history("h1", "open", 7200),
		history("h2", "resolved", 5000),
		history("h3", "regressed", 4000),
		// Long and unbroken, with a line break, so that the page scan proves it wraps.
		history("h4", "note", 1000, `Rolled back to v1.2.2\n${"deploy".repeat(40)}`),
		team("platform", "Platform"),
		team("shop", "Shop"),
		// Long and unbroken, so that the page scan proves it wraps.
		team("long", "Team".repeat(25)),
		await member("m4", "long", `${"a".repeat(60)}@${"b".repeat(60)}.example.com`, false),
		await member("m1", "platform", "oncall@example.com", true, VERIFY.confirmed),
		await member("m2", "platform", "new-starter@example.com", false, VERIFY.pending),
		await member("m3", "shop", "shop-owner@example.com", false),
		app("my-api", "platform", now - 120),
		app("my-shop", "shop"),
		app("quiet-app", "platform"),
		app("outside-new", "platform"),
		app("outside-full", "platform", now - 120),
		integration("int-new", "outside-new"),
		integration("int-full", "outside-full"),
		key("key-1", "int-full"),
		key("key-2", "int-full"),
		insert("rules", { id: "off", service_id: "quiet-app", enabled: 0, ...stamps }),
		insert("rules", { id: "most", service_id: "my-api", ...stamps }),
		insert("rules", {
			id: "long",
			service_id: "my-api",
			error_kind: "job",
			route_pattern: LONG_NAME,
			auto_resolve: 0,
			...stamps,
		}),
		insert("rules", { id: "pages", service_id: "my-api", error_kind: "page", ...stamps }),
		insert("rules", {
			id: "hooks",
			service_id: "my-api",
			route_pattern: "/webhooks/*",
			enabled: 0,
			...stamps,
		}),
		insert("unregistered_services", {
			org_id: "default",
			name: "forgotten-worker",
			last_seen_at: now - 300,
			dropped: 17,
		}),
		// Long and unbroken, so that the page scan proves it wraps.
		incident("open", {
			sample: "with-stack",
			appFingerprint: "checkout".repeat(25),
			message: `Cannot read ${"properties".repeat(19)}`,
			// Long and unbroken, so that the page scan proves it wraps.
			newInVersion: JSON.stringify({
				id: "v2",
				tag: `release-${"candidate".repeat(10)}`,
				heardAt: now - 7440,
				errorAt: now - 7200,
			}),
		}),
		incident("regressed", { service: "my-shop", sinceOpen: 12, quietFor: 5 * 3600 }),
		incident("acked", { sample: "status-only", environment: "staging" }),
		incident("resolved", {
			resolvedBy: "a-rather-long-name@engineering.example.com",
			errorKind: "job",
		}),
		incident("observing"),
		// Muted: one open for a while, one resolved until someone unmutes it.
		...Object.entries(MUTED).map(([id, title]) =>
			insert("incidents", {
				id,
				org_id: "default",
				service_id: "my-api",
				environment: "production",
				fingerprint: id,
				title,
				state: id === "muted-week" ? "acked" : "resolved",
				count: 3,
				first_seen_at: now - 7200,
				last_seen_at: now - 60,
				muted_until: id === "muted-week" ? now + 7 * 86_400 : 253_402_300_799,
				updated_at: now,
			})
		),
		incident("expired"),
		webhook("hook-ok", "PagerDuty", "ok", { last_ok_at: now - 3500 }),
		webhook("hook-failing", LONG_HOOK, "failing", {
			last_error: "no answer within 15 seconds",
			last_error_at: now - 600,
		}),
		delivery("d1", "sent", "alert.opened", "PagerDuty"),
		delivery("d2", "sent", "alert.opened", LONG_HOOK, "no answer within 15 seconds"),
		delivery("d3", "hook-only", "alert.acknowledged", "PagerDuty"),
		email("sent", "open", "sent"),
		email("quiet", "open", "sent", { transition: "still_open" }),
		email("failed", "open", "failed", { error: "E_RECIPIENT_NOT_ALLOWED" }),
		email("capped", "open", "capped"),
		email("waiting", "open", "failed", { missed_since: now - 3600 }),
		email("caught-up", "open", "failed", { summary_id: "catchup:1" }),
		email("over", "resolved", "sent", { transition: "resolved" }),
		email("test:my-api:1", null, "sent", { message_id: "test:my-api:1", transition: "test" }),
		email("test-failed", null, "failed", {
			message_id: "test:my-api:1",
			recipient: "second@example.com",
			transition: "test",
			error: "The mail server said no",
		}),
		insert("incident_history", {
			id: "h-key",
			org_id: "default",
			incident_id: "open",
			kind: "note",
			actor: `key:${LONG_KEY_NAME}`,
			body: "Looking into it.",
			at: now - 100,
		}),
		...["live", "revoked"].map((id) =>
			insert("api_keys", {
				id,
				org_id: "default",
				name: id === "live" ? LONG_KEY_NAME : "Old script",
				key_hash: id,
				apps_json: JSON.stringify(["my-api", LONG_NAME]),
				actions_json: JSON.stringify(["alert.list", "alert.read", "alert.ack"]),
				created_by: "admin@example.com",
				created_at: now - 9000,
				revoked_at: id === "live" ? null : now - 500,
			})
		),
		insert("audit_log", {
			id: "a1",
			org_id: "default",
			actor: "admin@example.com",
			action: "incident.ack",
			target: "acked",
			at: now - 1800,
		}),
	]);

	await SAMPLES.put(
		"with-stack",
		JSON.stringify({
			error: {
				name: "TypeError",
				message: "Cannot read properties of undefined (reading 'total')",
				stack:
					"TypeError: Cannot read properties of undefined (reading 'total')\n    at total (src/orders.ts:42:18)",
			},
		})
	);
	await SAMPLES.put(
		"status-only",
		JSON.stringify({ method: "GET", route: "/search", status: 500 })
	);
}
