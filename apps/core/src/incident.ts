import { DurableObject } from "cloudflare:workers";
import type { IncidentHistoryRow, IncidentState } from "./db/schema";
import type { Env } from "./env";
import type {
	IncidentIdentity,
	NotificationMessage,
	RecordInput,
	RecordResult,
	Version,
} from "./incident-types";
import {
	type Alert,
	acknowledge,
	type Email,
	forgetSample,
	isActive,
	isOldAndOver,
	momentOf,
	mute,
	newAlert,
	nextDueAt,
	oldestCounted,
	open,
	receive,
	resolve,
	sampleNotSaved,
	sampleSaved,
	sampleToRenew,
	tick,
	undoResolve,
	unmute,
	webhookEvent,
} from "./lifecycle";
import { reportSelf } from "./notifier/self";
import { TicketComment } from "./notifier/ticket-comment";
import { type WebhookEvent, WebhookOutbox } from "./notifier/webhook-outbox";
import { getServiceConfig, pickRule, type ServiceConfig } from "./rules-cache";

const SYNC_INTERVAL_SEC = 5 * 60;
const RETRY_BASE_SEC = 30;
const RETRY_MAX_SEC = 60 * 60;
// About a day, at up to an hour apart.
const MAX_RETRIES = 30;
const LIST_MESSAGE_CHARS = 200;

interface Stored extends Alert {
	id: string;
	incident: IncidentIdentity;
	muted: boolean;
	/** Missing on alerts saved by v0.3.0 and earlier. */
	route?: string;
	syncedAt: number;
	syncedTotal: number;
	retries: number;
	retryAt?: number;
}

type Moment = Pick<IncidentHistoryRow, "id" | "kind" | "at">;

const now = () => Math.floor(Date.now() / 1000);

export class Incident extends DurableObject<Env> {
	private flushing: Promise<unknown> = Promise.resolve();
	private readonly webhooks: WebhookOutbox;
	private readonly comment: TicketComment;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS buckets (second INTEGER PRIMARY KEY, count INTEGER NOT NULL)"
		);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL)"
		);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS moments (seq INTEGER PRIMARY KEY AUTOINCREMENT, moment TEXT NOT NULL)"
		);
		this.webhooks = new WebhookOutbox(ctx.storage, env);
		this.comment = new TicketComment(ctx.storage, env);
	}

	async record(input: RecordInput): Promise<RecordResult> {
		const at = now();
		const s = this.load() ?? this.create(input, at);
		Object.assign(s, { incident: input.incident, muted: input.muted });
		if (input.route !== undefined) s.route = input.route;
		const before = s.state;
		const { uncounted, email } = receive(s, input, at);
		for (const { second, count } of uncounted) {
			this.ctx.storage.sql.exec(
				"INSERT INTO buckets VALUES (?, ?) ON CONFLICT (second) DO UPDATE SET count = count + excluded.count",
				second,
				count
			);
		}
		let opened: Email | undefined;
		if (uncounted.length > 0) {
			const seconds = uncounted.map((u) => u.second);
			const [from, to] = [Math.min(...seconds), Math.max(...seconds)];
			opened = this.openIfDue(s, at, from, to, input.firstError);
		}
		const version = input.events.at(-1)?.version;
		this.keepMoment(before, s.state, at, this.tell(before, s, email ?? opened, at, version));

		this.save(s);
		await this.flush();
		return { incidentId: s.id, state: s.state, needsSample: s.sampleKey === undefined };
	}

	async attachSample(key: string): Promise<void> {
		const s = this.load();
		if (!s || s.sampleKey !== undefined) return;
		s.sampleKey = key;
		sampleSaved(s, now());
		s.dirty = true;
		this.save(s);
		await this.flush();
	}

	async ack(by?: string): Promise<boolean> {
		const s = this.load();
		const before = s?.state;
		const at = now();
		if (!s || !acknowledge(s, by, at)) return false;
		this.tell(before as IncidentState, s, undefined, at);
		this.save(s);
		await this.flush();
		return true;
	}

	async resolve(by?: string): Promise<boolean> {
		const s = this.load();
		const before = s?.state;
		const at = now();
		if (!s || !resolve(s, at, by)) return false;
		this.tell(before as IncidentState, s, undefined, at);
		this.clearCounts();
		this.save(s);
		await this.flush();
		return true;
	}

	async undoResolve(): Promise<boolean> {
		const s = this.load();
		const before = s?.state;
		const at = now();
		if (!s || !undoResolve(s, at)) return false;
		this.tell(before as IncidentState, s, undefined, at);
		this.save(s);
		await this.flush();
		return true;
	}

	async mute(seconds: number | null, by?: string): Promise<boolean> {
		const s = this.load();
		if (!s || !mute(s, seconds, by, now())) return false;
		this.save(s);
		await this.flush();
		return true;
	}

	async unmute(): Promise<boolean> {
		const s = this.load();
		if (!s || !unmute(s, now())) return false;
		this.save(s);
		await this.flush();
		return true;
	}

	/** For the nightly clean-up. True once nothing is held here about an alert that old. */
	async expire(lastSeenBefore: number): Promise<boolean> {
		await this.flushing.catch(() => {});
		const s = this.load();
		if (!s) return true;
		if (isOldAndOver(s, lastSeenBefore)) {
			await this.forget();
			return true;
		}
		// D1 is behind, so brought up to date it isn't picked again.
		s.dirty = true;
		this.save(s);
		await this.flush();
		return false;
	}

	/** As of now, for the alert's page and the API; D1 can be a few minutes behind. */
	numbers() {
		const s = this.load();
		return (
			s && {
				count: s.count,
				total: s.total,
				since: s.since,
				firstSeenVersion: s.firstSeenVersion,
				lastSeenAt: s.lastSeenAt,
				autoResolve: s.rule.autoResolve !== false,
				asSent: this.asSent(s),
				stack: s.error?.stack,
				mutedUntil: s.mutedUntil,
				ackedBy: s.ackedBy,
				ackedAt: s.ackedAt,
			}
		);
	}

	async alarm(): Promise<void> {
		const before = this.load();
		if (!before) return;
		const config = await this.currentConfig(before);
		// Errors and button presses can arrive during that read.
		const s = this.load();
		if (!s) return;
		if (config && s.route !== undefined) {
			s.rule = pickRule(config, s.route, s.incident.errorKind ?? "request");
			s.muted = !config.alertEnvironments.includes(s.incident.environment);
		}
		const was = s.state;
		const at = now();
		const email = tick(s, at);
		// Not told by the email: a muted alert resolves without one.
		if (isActive(was) && s.state === "resolved") this.clearCounts();
		this.keepMoment(was, s.state, at, this.tell(was, s, email, at));
		this.save(s);
		// Only here: a person or a new error must not wait for the bucket, or for a webhook.
		if (!(await this.flush(true))) return;
		const latest = this.load();
		if (!latest) return;
		const muted = latest.mutedUntil !== undefined && latest.mutedUntil > now();
		// Together, so that neither waits for the other's address.
		await Promise.all([
			this.webhooks.run({ id: latest.id, incident: latest.incident, muted }),
			this.comment.run(latest.incident, muted || latest.muted),
		]);
		await this.scheduleAlarm();
	}

	private async currentConfig(s: Stored): Promise<ServiceConfig | undefined> {
		if (!isActive(s.state) || s.route === undefined) return;
		const { serviceName, serviceId, orgId } = s.incident;
		try {
			const config = await getServiceConfig(this.env, serviceName, orgId);
			if (config?.id === serviceId) return config;
			console.warn("keeping an alert's saved rule: its app wasn't found", { service: serviceName });
		} catch (err) {
			console.error("keeping an alert's saved rule: it couldn't be read", { err: String(err) });
		}
	}

	private load(): Stored | undefined {
		const s = this.ctx.storage.kv.get<Stored>("incident");
		// Acknowledged before reminders carried on: only errors from now on count.
		if (s?.state === "acked" && s.reminders === undefined) {
			Object.assign(s, { reminders: 0, notifiedCount: s.count });
		}
		return s;
	}

	private save(s: Stored): void {
		this.ctx.storage.kv.put("incident", s);
	}

	private create({ incident, rule, muted }: RecordInput, at: number): Stored {
		return {
			id: crypto.randomUUID(),
			incident,
			muted,
			...newAlert(rule, at),
			syncedAt: 0,
			syncedTotal: 0,
			retries: 0,
		};
	}

	private clearCounts(): void {
		this.ctx.storage.sql.exec("DELETE FROM buckets");
	}

	private openIfDue(
		s: Stored,
		at: number,
		from: number,
		to: number,
		firstError?: boolean
	): Email | undefined {
		const { sql } = this.ctx.storage;
		sql.exec("DELETE FROM buckets WHERE second < ?", oldestCounted(at));
		if (!s.rule.enabled) return;
		const window = s.rule.windowMin * 60;
		// The latest period with enough errors, looking only at periods the new ones fall in.
		const [found] = sql
			.exec<{ since: number }>(
				`SELECT since FROM (
					SELECT second, SUM(count) OVER period AS total, MIN(second) OVER period AS since
					FROM buckets WHERE second > ? AND second < ?
					WINDOW period AS (ORDER BY second RANGE BETWEEN ${window - 1} PRECEDING AND CURRENT ROW)
				) WHERE total >= ? ORDER BY second DESC LIMIT 1`,
				from - window,
				to + window,
				s.rule.count
			)
			.toArray();
		// Only from observing: a retry of the first error can arrive after its alert has ended.
		if (!found && !(firstError && s.state === "observing")) return;
		const since = found?.since ?? from;
		const { count } = sql
			.exec<{ count: number }>("SELECT SUM(count) AS count FROM buckets WHERE second >= ?", since)
			.one();
		const email = open(s, { since, count }, at);
		if (found || !email) return email;
		return { ...email, firstError: { count: s.rule.count, windowMin: s.rule.windowMin } };
	}

	/**
	 * Keeps the email and the webhook event a change calls for, under one id, which it returns so
	 * that the moment can share it. An error that came back also owes its ticket a comment.
	 */
	private tell(
		before: IncidentState,
		s: Stored,
		email: Email | undefined,
		at: number,
		version?: Version
	): string {
		const id = crypto.randomUUID();
		// The app doesn't alert from this environment.
		if (s.muted) return id;
		if (email) {
			const message: NotificationMessage = {
				id,
				...email,
				incident: { ...s.incident, id: s.id, ...email.incident },
			};
			this.ctx.storage.sql.exec("INSERT INTO outbox (message) VALUES (?)", JSON.stringify(message));
		}
		const type = webhookEvent(before, s, email?.transition);
		if (type) this.webhooks.keep({ id, type, at, alert: this.asSent(s) });
		// Not on an undo, which also brings it back but emails nothing.
		if (email?.transition === "regressed") this.comment.keep({ at, count: s.count, version });
		return id;
	}

	private asSent({ incident, ...s }: Stored): WebhookEvent["alert"] {
		return {
			title: incident.title,
			state: s.state,
			kind: incident.errorKind ?? "request",
			app: { id: incident.serviceId, name: incident.serviceName },
			environment: incident.environment,
			fingerprint: incident.appFingerprint ?? incident.fingerprint,
			count: s.count,
			openedAt: s.openedAt,
			firstSeenAt: s.firstSeenAt,
			lastSeenAt: s.lastSeenAt,
			firstSeenVersion: s.firstSeenVersion,
			newInVersion: s.newInVersion,
			error: s.error && { name: s.error.name, message: s.error.message },
		};
	}

	/** Kept here until D1 has it. It takes its email's id, so that the two show as one. */
	private keepMoment(before: IncidentState, after: IncidentState, at: number, id: string): void {
		const kind = momentOf(before, after);
		if (!kind) return;
		const moment: Moment = { id, kind, at };
		this.ctx.storage.sql.exec("INSERT INTO moments (moment) VALUES (?)", JSON.stringify(moment));
	}

	/** False if D1 or the queue failed, which is retried. */
	private flush(renew = false): Promise<boolean> {
		const flushed = this.flushing.catch(() => {}).then(() => this.syncAndSend(renew));
		this.flushing = flushed;
		return flushed;
	}

	private async syncAndSend(renew: boolean): Promise<boolean> {
		let sent = true;
		try {
			const s = this.load();
			// Read before the write: an email queued during it must wait for its moment to be saved.
			const emails = this.pending();
			if (
				s &&
				(s.dirty || this.syncIsDue(s) || this.moments().length > 0) &&
				!(await this.syncToD1(s))
			) {
				await this.forget();
				return true;
			}
			for (const { seq, message } of emails) {
				await this.env.NOTIFICATIONS.send(JSON.parse(message));
				this.ctx.storage.sql.exec("DELETE FROM outbox WHERE seq = ?", seq);
			}
			this.settle((latest) => {
				latest.retries = 0;
				latest.retryAt = undefined;
			});
		} catch (err) {
			sent = false;
			await reportSelf(this.env, "incident", err);
			this.settle((latest) => {
				latest.retries += 1;
				if (latest.retries > MAX_RETRIES) {
					latest.retryAt = undefined;
					return;
				}
				latest.retryAt =
					now() + Math.min(RETRY_BASE_SEC * 2 ** (latest.retries - 1), RETRY_MAX_SEC);
			});
		}
		if (renew) await this.renewSample();
		await this.scheduleAlarm();
		return sent;
	}

	private async renewSample(): Promise<void> {
		const s = this.load();
		if (!s) return;
		const at = now();
		const key = sampleToRenew(s, at);
		if (key === undefined) return;
		let change: (latest: Stored) => void;
		try {
			// Deleting an app leaves its alerts here. Nothing of theirs is to be kept.
			const app = await this.env.DB.prepare("SELECT 1 FROM services WHERE org_id = ? AND id = ?")
				.bind(s.incident.orgId, s.incident.serviceId)
				.first();
			if (!app) return this.forget();
			const object = await this.env.SAMPLES.get(key);
			if (object) {
				await this.env.SAMPLES.put(key, await object.arrayBuffer(), {
					httpMetadata: object.httpMetadata,
				});
			}
			change = object ? (latest) => sampleSaved(latest, at) : forgetSample;
		} catch (err) {
			console.error("keeping an alert's sample failed", { err: String(err) });
			change = (latest) => sampleNotSaved(latest, at);
		}
		// The alert may have opened again, with another sample, while the bucket was busy.
		this.settle((latest) => {
			if (latest.sampleKey === key) change(latest);
		});
	}

	private async forget(): Promise<void> {
		this.ctx.storage.kv.delete("incident");
		this.ctx.storage.sql.exec("DELETE FROM buckets");
		this.ctx.storage.sql.exec("DELETE FROM outbox");
		this.ctx.storage.sql.exec("DELETE FROM moments");
		this.webhooks.clear();
		this.comment.clear();
		await this.ctx.storage.deleteAlarm();
	}

	private settle(change: (latest: Stored) => void): void {
		const latest = this.load();
		if (!latest) return;
		change(latest);
		this.save(latest);
	}

	private pending(): { seq: number; message: string }[] {
		return this.ctx.storage.sql
			.exec<{ seq: number; message: string }>("SELECT seq, message FROM outbox ORDER BY seq")
			.toArray();
	}

	private moments(): { seq: number; moment: string }[] {
		return this.ctx.storage.sql
			.exec<{ seq: number; moment: string }>("SELECT seq, moment FROM moments ORDER BY seq")
			.toArray();
	}

	private syncIsDue(s: Stored): boolean {
		return isActive(s.state) && s.total > s.syncedTotal && now() >= s.syncedAt + SYNC_INTERVAL_SEC;
	}

	private async syncToD1(s: Stored): Promise<boolean> {
		const at = now();
		// An alert resolved before this was kept has no resolvedBy, and nothing is guessed about it.
		const ended = s.state === "resolved" && "resolvedBy" in s;
		const moments = this.moments();
		const upsert = this.env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
				first_seen_at, last_seen_at, first_seen_version, sample_r2_key, updated_at, count_since_open,
				resolved_at, resolved_by, app_fingerprint, error_message, resolve_after_min, error_kind,
				muted_until, new_in_version, opened_at, error_name)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19, ?20, ?21, ?22, ?23, ?24
			WHERE EXISTS (SELECT 1 FROM services WHERE org_id = ?2 AND id = ?3)
			ON CONFLICT (org_id, service_id, environment, fingerprint) DO UPDATE SET
				title = excluded.title, state = excluded.state, count = excluded.count,
				count_since_open = excluded.count_since_open,
				resolved_at = excluded.resolved_at, resolved_by = excluded.resolved_by,
				app_fingerprint = excluded.app_fingerprint,
				error_message = excluded.error_message,
				resolve_after_min = excluded.resolve_after_min,
				error_kind = excluded.error_kind,
				muted_until = excluded.muted_until,
				new_in_version = excluded.new_in_version,
				opened_at = excluded.opened_at,
				error_name = excluded.error_name,
				first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
				last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at,
				sample_r2_key = COALESCE(excluded.sample_r2_key, sample_r2_key)
			RETURNING id`
		).bind(
			s.id,
			s.incident.orgId,
			s.incident.serviceId,
			s.incident.environment,
			s.incident.fingerprint,
			s.incident.title,
			s.state,
			s.total,
			s.firstSeenAt,
			s.lastSeenAt,
			s.firstSeenVersion?.id ?? null,
			s.sampleKey ?? null,
			at,
			s.count,
			ended ? (s.resolvedAt ?? null) : null,
			ended ? (s.resolvedBy ?? null) : null,
			s.incident.appFingerprint ?? null,
			// Half of a two-part character is no use.
			s.error?.message.slice(0, LIST_MESSAGE_CHARS).replace(/[\uD800-\uDBFF]$/, "") ?? null,
			s.rule.resolveAfterMin,
			s.incident.errorKind ?? null,
			s.mutedUntil ?? null,
			s.newInVersion ? JSON.stringify(s.newInVersion) : null,
			s.openedAt ?? null,
			s.error?.name ?? null
		);
		const [written] = await this.env.DB.batch<{ id: string }>([
			upsert,
			// Found by its unique columns: D1's id for the alert can differ from this object's.
			...moments.map(({ moment }) => {
				const { id, kind, at } = JSON.parse(moment) as Moment;
				return this.env.DB.prepare(
					`INSERT OR IGNORE INTO incident_history (id, org_id, incident_id, kind, at)
					SELECT ?1, org_id, id, ?2, ?3 FROM incidents
					WHERE org_id = ?4 AND service_id = ?5 AND environment = ?6 AND fingerprint = ?7`
				).bind(
					id,
					kind,
					at,
					s.incident.orgId,
					s.incident.serviceId,
					s.incident.environment,
					s.incident.fingerprint
				);
			}),
		]);
		const [row] = written.results;
		if (!row) return false;
		for (const { seq } of moments) {
			this.ctx.storage.sql.exec("DELETE FROM moments WHERE seq = ?", seq);
		}
		this.settle((latest) => {
			latest.id = row.id;
			latest.syncedAt = at;
			latest.syncedTotal = s.total;
			latest.dirty =
				latest.state !== s.state ||
				latest.sampleKey !== s.sampleKey ||
				latest.mutedUntil !== s.mutedUntil ||
				// Deleted during the write, so D1 still holds it.
				(s.error !== undefined && latest.error === undefined) ||
				(s.newInVersion !== undefined && latest.newInVersion === undefined);
		});
		return true;
	}

	private async scheduleAlarm(): Promise<void> {
		const s = this.load();
		if (!s) return;
		const due: number[] = [];
		if (s.retryAt !== undefined) due.push(s.retryAt);
		// Sent only after a flush succeeds, so while one is failing they wait for its retry.
		const webhook = s.retries === 0 ? this.webhooks.nextDueAt() : undefined;
		if (webhook !== undefined) due.push(webhook);
		const comment = s.retries === 0 ? this.comment.nextDueAt() : undefined;
		if (comment !== undefined) due.push(comment);
		const next = nextDueAt(s);
		if (next !== undefined) due.push(next);
		if (isActive(s.state) && s.retries === 0 && s.total > s.syncedTotal) {
			due.push(s.syncedAt + SYNC_INTERVAL_SEC);
		}
		if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due) * 1000);
		else await this.ctx.storage.deleteAlarm();
	}
}
