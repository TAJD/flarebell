// The public demo's alerts. Everything here is made up.
// Node runs this file as it is, so its imports must be types only.

import type { ErrorEvent, ErrorInfo } from "../../packages/shared/src/index";
import type { NotificationMessage, Transition } from "../../apps/core/src/incident-types";

const MIN = 60;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ORG = "default";
const TEAM = { id: "demo-team", name: "Demo team" };
const PEOPLE = ["sam@example.com", "alex@example.com"];

interface DemoEmail {
	transition: Transition;
	/** Seconds before now. */
	ago: number;
	count: number;
	nextInMin?: number;
}

interface DemoAlert {
	id: string;
	app: string;
	title: string;
	state: "open" | "regressed" | "acked" | "resolved";
	version: string;
	request?: { method: string; route: string; status: number };
	error: ErrorInfo;
	count: number;
	/** Seconds before now, as are the times below. */
	last: number;
	/** The first email is the alert opening, 2 minutes after its first error. */
	emails: DemoEmail[];
	did?: { action: "incident.ack" | "incident.resolve"; ago: number };
	note?: { body: string; ago: number };
}

const ALERTS: DemoAlert[] = [
	{
		id: "demo-orders",
		app: "demo-shop (TypeScript)",
		title: "TypeError in GET /orders/:id",
		state: "open",
		version: "v2.4.0",
		request: { method: "GET", route: "/orders/:id", status: 500 },
		error: {
			name: "TypeError",
			message: "Cannot read properties of undefined (reading 'total')",
			stack: [
				"TypeError: Cannot read properties of undefined (reading 'total')",
				"    at calculateTotal (src/orders.ts:42:18)",
				"    at showOrder (src/orders.ts:17:9)",
			].join("\n"),
		},
		count: 148,
		last: 20,
		emails: [
			{ transition: "open", ago: 50 * MIN, count: 5 },
			{ transition: "still_firing", ago: 20 * MIN, count: 96, nextInMin: 60 },
		],
	},
	{
		id: "demo-invoices",
		app: "demo-billing (Python)",
		title: "KeyError in POST /invoices",
		state: "regressed",
		version: "v1.9.2",
		request: { method: "POST", route: "/invoices", status: 500 },
		error: {
			name: "KeyError",
			message: "'currency'",
			stack: [
				"Traceback (most recent call last):",
				'  File "/app/billing/views.py", line 58, in create_invoice',
				"    total = price(order)",
				'  File "/app/billing/pricing.py", line 21, in price',
				'    return convert(order["amount"], order["currency"])',
				"KeyError: 'currency'",
			].join("\n"),
		},
		count: 9,
		last: 3 * MIN,
		emails: [
			{ transition: "open", ago: 2 * DAY, count: 5 },
			{ transition: "resolved", ago: 2 * DAY - 45 * MIN, count: 31 },
			{ transition: "regressed", ago: 12 * MIN, count: 5 },
		],
	},
	{
		id: "demo-reminders",
		app: "demo-mailer (Elixir)",
		title: "DBConnection.ConnectionError in job SendReminders",
		state: "acked",
		version: "v0.8.1",
		error: {
			name: "DBConnection.ConnectionError",
			message: "connection not available and request was dropped from queue after 2000ms",
			stack: [
				"** (DBConnection.ConnectionError) connection not available and request was dropped from queue after 2000ms",
				"    (demo_mailer 0.8.1) lib/demo_mailer/reminders.ex:34: DemoMailer.Reminders.due/1",
				"    (demo_mailer 0.8.1) lib/demo_mailer/workers/send_reminders.ex:12: DemoMailer.Workers.SendReminders.perform/1",
			].join("\n"),
		},
		count: 62,
		last: 8 * MIN,
		emails: [{ transition: "open", ago: 3 * HOUR, count: 5 }],
		did: { action: "incident.ack", ago: 2 * HOUR + 50 * MIN },
		note: {
			body: "The connection pool is too small for the evening run. A fix is in review.",
			ago: 2 * HOUR,
		},
	},
	{
		id: "demo-search",
		app: "demo-shop (TypeScript)",
		title: "TimeoutError in GET /search",
		state: "resolved",
		version: "v2.3.7",
		request: { method: "GET", route: "/search", status: 504 },
		error: {
			name: "TimeoutError",
			message: "The search index took longer than 5000 ms to answer",
			stack: [
				"TimeoutError: The search index took longer than 5000 ms to answer",
				"    at querySearch (src/search.ts:28:11)",
			].join("\n"),
		},
		count: 23,
		last: 26 * HOUR,
		emails: [
			{ transition: "open", ago: 27 * HOUR, count: 5 },
			{ transition: "resolved", ago: 26 * HOUR - 30 * MIN, count: 23 },
		],
	},
	{
		id: "demo-export",
		app: "demo-billing (Python)",
		title: "ValueError in job monthly_export",
		state: "resolved",
		version: "v1.9.0",
		error: {
			name: "ValueError",
			message: "time data '31/02' does not match format '%d/%m'",
			stack: [
				"Traceback (most recent call last):",
				'  File "/app/billing/jobs/monthly_export.py", line 40, in run',
				"    due = datetime.strptime(row.due, '%d/%m')",
				"ValueError: time data '31/02' does not match format '%d/%m'",
			].join("\n"),
		},
		count: 12,
		last: 3 * DAY,
		emails: [{ transition: "open", ago: 3 * DAY + HOUR, count: 5 }],
		did: { action: "incident.resolve", ago: 3 * DAY - 10 * MIN },
		note: { body: "Fixed in v1.9.1. The dates are now checked on import.", ago: 3 * DAY - 9 * MIN },
	},
];

type Row = Record<string, string | number | null>;

const literal = (value: string | number | null) =>
	value === null
		? "NULL"
		: typeof value === "number"
			? String(value)
			: `'${value.replaceAll("'", "''")}'`;

const insert = (table: string, row: Row) =>
	`INSERT INTO ${table} (${Object.keys(row).join(", ")}) VALUES (${Object.values(row).map(literal).join(", ")});`;

// Children first. Only the demo's own rows go, whatever database this is run on.
const CLEAR = [
	"audit_log",
	"incident_history",
	"notifications",
	"incidents",
	"team_members",
	"services",
	"teams",
].map((table) => `DELETE FROM ${table} WHERE org_id = '${ORG}' AND id LIKE 'demo-%';`);

const appId = (app: string) => app.split(" ")[0];

export function demoData(now: number) {
	const stamps = { org_id: ORG, created_at: now - 30 * DAY, updated_at: now - 30 * DAY };
	const objects: Record<string, unknown> = {};
	const sql = [
		...CLEAR,
		insert("teams", { ...TEAM, ...stamps }),
		...PEOPLE.map((email, i) =>
			insert("team_members", {
				id: `demo-person-${i}`,
				org_id: ORG,
				team_id: TEAM.id,
				email,
				verified_at: now - 30 * DAY,
				created_at: now - 30 * DAY,
			})
		),
		...[...new Set(ALERTS.map(({ app }) => app))].map((app) =>
			insert("services", { id: appId(app), team_id: TEAM.id, name: app, last_heard_at: now, ...stamps })
		),
	];

	for (const alert of ALERTS) {
		const { id, error, request, did, note } = alert;
		const serviceId = appId(alert.app);
		const errorKind = request ? "request" : "job";
		const lastSeen = now - alert.last;
		const firstSeen = now - alert.emails[0].ago - 2 * MIN;
		const reopened = alert.emails.find(({ transition }) => transition === "regressed");
		const openedAt = now - (reopened ?? alert.emails[0]).ago;
		const resolved = alert.emails.find(({ transition }) => transition === "resolved");
		const sample: ErrorEvent = {
			service: alert.app,
			environment: "production",
			timestamp: lastSeen,
			errorKind,
			...request,
			error,
		} as ErrorEvent;
		objects[`demo/samples/${id}.json`] = sample;
		sql.push(
			insert("incidents", {
				id,
				org_id: ORG,
				service_id: serviceId,
				environment: "production",
				fingerprint: id,
				title: alert.title,
				error_kind: errorKind,
				error_name: error.name,
				error_message: error.message ?? null,
				state: alert.state,
				count: alert.count + (reopened && resolved ? resolved.count : 0),
				count_since_open: alert.count,
				first_seen_at: firstSeen,
				last_seen_at: lastSeen,
				opened_at: openedAt,
				resolved_at: alert.state === "resolved" ? now - (did ?? resolved)!.ago : null,
				resolved_by: alert.state === "resolved" && did ? PEOPLE[0] : null,
				first_seen_version: alert.version,
				sample_r2_key: `demo/samples/${id}.json`,
				updated_at: lastSeen,
			})
		);

		for (const { transition, ago, count, nextInMin } of alert.emails) {
			const messageId = `${id}-${transition}`;
			const at = now - ago;
			const message: NotificationMessage = {
				id: messageId,
				transition,
				at,
				hourlyCap: 20,
				incident: {
					id,
					orgId: ORG,
					serviceId,
					serviceName: alert.app,
					environment: "production",
					fingerprint: id,
					errorKind,
					title: alert.title,
					count,
					since: transition === "regressed" ? at - 2 * MIN : firstSeen,
					firstSeenAt: firstSeen,
					lastSeenAt: transition === "resolved" ? at - 30 * MIN : at - 10,
					firstSeenVersion: { id: alert.version },
					error,
				},
				...(nextInMin ? { reminder: { nextInMin } } : {}),
			};
			objects[`demo/emails/${messageId}.json`] = { message, team: TEAM };
			if (transition !== "still_firing") {
				sql.push(
					insert("incident_history", {
						id: messageId,
						org_id: ORG,
						incident_id: id,
						kind: transition,
						at,
					})
				);
			}
			sql.push(
				...PEOPLE.map((recipient, i) =>
					insert("notifications", {
						id: `${messageId}-${i}`,
						org_id: ORG,
						incident_id: id,
						message_id: messageId,
						recipient,
						transition,
						status: "sent",
						sent_at: at,
					})
				)
			);
		}
		if (did) {
			sql.push(
				insert("audit_log", {
					id: `${id}-did`,
					org_id: ORG,
					actor: PEOPLE[0],
					action: did.action,
					target: id,
					at: now - did.ago,
				})
			);
		}
		if (note) {
			sql.push(
				insert("incident_history", {
					id: `${id}-note`,
					org_id: ORG,
					incident_id: id,
					kind: "note",
					actor: PEOPLE[1],
					body: note.body,
					at: now - note.ago,
				})
			);
		}
	}
	return { sql, objects };
}
