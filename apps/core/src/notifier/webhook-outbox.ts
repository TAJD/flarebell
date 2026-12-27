// An alert's webhook events, held in its Durable Object until each address has had them. Not a
// queue: a queue keeps no order, and its consumer would make emails wait for a hanging address.

import { retryDelaySec } from "../backoff";
import type { Env } from "../env";
import type { IncidentIdentity, WebhookEventType } from "../incident-types";
import { type WebhookAlert, webhookBody } from "../webhook-format";
import { renderWebhookFailing } from "./render";
import { emailOperator } from "./self";
import { latestResult, postWebhook } from "./webhook";

const GIVE_UP_AFTER_SEC = 24 * 60 * 60;
const TELL_OPERATOR_AT = 6;

/** An event and the alert as it was then. The alert's id is D1's, so it is filled in later. */
export interface WebhookEvent {
	id: string;
	type: WebhookEventType;
	at: number;
	alert: Omit<WebhookAlert, "id">;
}

interface Send {
	messageId: string;
	type: WebhookEventType;
	/** When the event happened, which is what giving up counts from. */
	at: number;
	body: string;
	attempts: number;
}

interface Webhook {
	id: string;
	name: string;
	url: string;
	secret: string;
}

const now = () => Math.floor(Date.now() / 1000);

export class WebhookOutbox {
	constructor(
		private storage: DurableObjectStorage,
		private env: Env
	) {
		storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS events (seq INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)"
		);
		storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS sends (seq INTEGER PRIMARY KEY AUTOINCREMENT, webhook_id TEXT NOT NULL, next_at INTEGER NOT NULL, send TEXT NOT NULL)"
		);
	}

	keep(event: WebhookEvent): void {
		this.storage.sql.exec("INSERT INTO events (event) VALUES (?)", JSON.stringify(event));
	}

	clear(): void {
		this.storage.sql.exec("DELETE FROM events");
		this.storage.sql.exec("DELETE FROM sends");
		this.storage.kv.delete("webhooksHeld");
	}

	/** When there is next something to do, in seconds. */
	nextDueAt(): number | undefined {
		const { due } = this.storage.sql
			.exec<{ due: number | null }>(
				`SELECT MIN(due) AS due FROM (
					SELECT 0 AS due FROM events
					UNION ALL
					SELECT next_at FROM sends WHERE seq IN (SELECT MIN(seq) FROM sends GROUP BY webhook_id)
				)`
			)
			.one();
		if (due === null) return;
		return Math.max(due, this.held()?.until ?? 0, now());
	}

	/**
	 * Sends what is due: each address its oldest event only, so that it gets them in order, and
	 * the addresses at the same time, so that one doesn't wait for another.
	 */
	async run(alert: { id: string; incident: IncidentIdentity; muted: boolean }): Promise<void> {
		if ((this.held()?.until ?? 0) > now()) return;
		try {
			await this.spread(alert);
			await this.send(alert.incident);
			this.storage.kv.delete("webhooksHeld");
		} catch (err) {
			// Kept apart from the alert's own retries, which are for email and D1.
			const attempts = (this.held()?.attempts ?? 0) + 1;
			this.storage.kv.put("webhooksHeld", { attempts, until: now() + retryDelaySec(attempts) });
			console.error("sending an alert's webhooks failed", { err: String(err) });
		}
	}

	private held() {
		return this.storage.kv.get<{ attempts: number; until: number }>("webhooksHeld");
	}

	private events() {
		return this.storage.sql
			.exec<{ seq: number; event: string }>("SELECT seq, event FROM events ORDER BY seq")
			.toArray();
	}

	/** Turns each waiting event into one send for each address the app's team has now. */
	private async spread({
		id,
		incident,
		muted,
	}: {
		id: string;
		incident: IncidentIdentity;
		muted: boolean;
	}): Promise<void> {
		if (this.events().length === 0) return;
		const { results } = await this.env.DB.prepare(
			`SELECT w.id, s.webhook_messages AS withMessage FROM services s
			JOIN webhooks w ON w.org_id = s.org_id AND w.team_id = s.team_id
			WHERE s.org_id = ? AND s.id = ?`
		)
			.bind(incident.orgId, incident.serviceId)
			.all<{ id: string; withMessage: number }>();
		// Read again: more can have arrived meanwhile, and they are sent with these.
		for (const { seq, event } of this.events()) {
			const { id: messageId, type, at, alert } = JSON.parse(event) as WebhookEvent;
			this.storage.sql.exec("DELETE FROM events WHERE seq = ?", seq);
			if (muted && type !== "alert.acknowledged" && type !== "alert.resolved") continue;
			for (const webhook of results) {
				const body = webhookBody(
					type,
					at,
					{ ...alert, id },
					{ publicUrl: this.env.PUBLIC_URL, withMessage: webhook.withMessage === 1 }
				);
				const send: Send = { messageId, type, at, body, attempts: 0 };
				this.storage.sql.exec(
					"INSERT INTO sends (webhook_id, next_at, send) VALUES (?, 0, ?)",
					webhook.id,
					JSON.stringify(send)
				);
			}
		}
	}

	private async send(incident: IncidentIdentity): Promise<void> {
		const due = this.storage.sql
			.exec<{ seq: number; webhook_id: string; send: string }>(
				`SELECT seq, webhook_id, send FROM sends
				WHERE seq IN (SELECT MIN(seq) FROM sends GROUP BY webhook_id) AND next_at <= ?`,
				now()
			)
			.toArray();
		if (due.length === 0) return;
		// Read for each run and not kept here, so that a removed webhook gets nothing more.
		const { results } = await this.env.DB.prepare(
			`SELECT id, name, url, secret FROM webhooks
			WHERE org_id = ? AND id IN (SELECT value FROM json_each(?))`
		)
			.bind(incident.orgId, JSON.stringify(due.map((row) => row.webhook_id)))
			.all<Webhook>();
		await Promise.all(
			due.map(async ({ seq, webhook_id, send }) => {
				const webhook = results.find(({ id }) => id === webhook_id);
				if (!webhook) {
					this.storage.sql.exec("DELETE FROM sends WHERE webhook_id = ?", webhook_id);
					return;
				}
				await this.attempt(incident, webhook, seq, JSON.parse(send) as Send);
			})
		);
	}

	private async attempt(
		incident: IncidentIdentity,
		webhook: Webhook,
		seq: number,
		send: Send
	): Promise<void> {
		const error = await postWebhook(webhook, { id: send.messageId, body: send.body });
		const at = now();
		const attempts = send.attempts + 1;
		const giveUpAt = send.at + GIVE_UP_AFTER_SEC;
		const status = !error ? "delivered" : at >= giveUpAt ? "failed" : "retrying";
		if (status === "retrying") {
			this.storage.sql.exec(
				"UPDATE sends SET next_at = ?, send = ? WHERE seq = ?",
				Math.min(at + retryDelaySec(attempts), giveUpAt),
				JSON.stringify({ ...send, attempts }),
				seq
			);
		} else this.storage.sql.exec("DELETE FROM sends WHERE seq = ?", seq);

		const { orgId, serviceId, environment, fingerprint } = incident;
		try {
			await this.env.DB.batch([
				// Found by its unique columns: D1's id for the alert can differ from the object's.
				this.env.DB.prepare(
					`INSERT INTO webhook_deliveries
						(id, org_id, incident_id, webhook_id, webhook_name, message_id, type, status, error, at)
					SELECT ?1, i.org_id, i.id, w.id, w.name, ?2, ?3, ?4, ?5, ?6 FROM incidents i
					JOIN webhooks w ON w.org_id = i.org_id AND w.id = ?7
					WHERE i.org_id = ?8 AND i.service_id = ?9 AND i.environment = ?10
						AND i.fingerprint = ?11
					ON CONFLICT (org_id, message_id, webhook_id) DO UPDATE SET
						status = excluded.status, error = excluded.error, at = excluded.at`
				).bind(
					crypto.randomUUID(),
					send.messageId,
					send.type,
					status,
					error ?? null,
					at,
					webhook.id,
					orgId,
					serviceId,
					environment,
					fingerprint
				),
				latestResult(this.env.DB, orgId, webhook.id, error, at),
			]);
		} catch (err) {
			// The send is settled above, so this must not have it sent again.
			console.error("saving a webhook's result failed", { err: String(err) });
		}
		if (error && attempts === TELL_OPERATOR_AT) {
			await emailOperator(
				this.env,
				`webhook:${webhook.id}`,
				renderWebhookFailing(
					{ name: webhook.name, serviceId, serviceName: incident.serviceName, error },
					this.env.PUBLIC_URL
				)
			);
		}
	}
}
