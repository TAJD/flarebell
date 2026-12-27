// The exceptions to the architecture tests. Each needs a reason a reviewer would accept.

export const ORG_SCOPE_EXCEPTIONS: Record<string, { queries: number; reason: string }> = {
	"notifier/catch-up.ts#sendCatchUps": {
		queries: 2,
		reason: "The cron job retries unsent emails for every org, and groups them by org_id",
	},
	"services/members.ts#findInvitation": {
		queries: 1,
		reason: "The emailed token is all the visitor has; the org comes from the row it finds",
	},
};

export const IN_EXCEPTIONS: Record<string, string> = {
	"services/incidents.ts#listAlerts": "The list is one of two state literals, not bound parameters",
};

export const DEPENDENT_ROW_EXCEPTIONS: Record<string, string> = {
	"services/teams.ts#deleteTeam: teams -> services":
		"deleteTeam refuses while the team still owns a service",
	"services/webhooks.ts#removeWebhook: webhooks -> webhook_deliveries":
		"A removed webhook's deliveries stay as its alerts' history, and carry its name",
	"services/teams.ts#deleteTeam: webhooks -> webhook_deliveries":
		"Its apps are gone by then, and a moved app's history keeps the webhook's name",
};

export const SQL_PLACES: Record<string, string> = {
	"services/": "The service layer",
	"incident.ts": "The alert's Durable Object writes its own state",
	"rules-cache.ts": "Loads an app's rules for the alert pipeline",
	"ingest/": "Checks credentials and replay before a request reaches a service",
	"notifier/": "The email code records what it sends",
};
