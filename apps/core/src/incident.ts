import { DurableObject } from "cloudflare:workers";
import type { ErrorInfo } from "@flarebell/shared";
import type { IncidentState } from "./db/schema";
import type { Env } from "./env";
import type {
	IncidentIdentity,
	NotificationMessage,
	RecordInput,
	RecordResult,
	RuleConfig,
	Transition,
	Version,
} from "./incident-types";
import { reportSelf } from "./notifier/self";

const OBSERVING_EXPIRY_SEC = 30 * 60;
const SYNC_INTERVAL_SEC = 5 * 60;
const RETRY_BASE_SEC = 30;
const RETRY_MAX_SEC = 60 * 60;
const MAX_RETRIES = 10;

interface Stored {
	id: string;
	incident: IncidentIdentity;
	rule: RuleConfig;
	muted: boolean;
	state: IncidentState;
	total: number;
	count: number;
	since: number;
	firstSeenAt: number;
	lastSeenAt: number;
	firstSeenVersion?: Version;
	sampleKey?: string;
	error?: ErrorInfo;
	notifiedAt: number;
	notifiedCount: number;
	syncedAt: number;
	syncedTotal: number;
	dirty: boolean;
	retries: number;
	retryAt?: number;
	resolvedAt?: number;
}

const now = () => Math.floor(Date.now() / 1000);
const isFiring = (state: IncidentState) => state === "open" || state === "regressed";
const isActive = (state: IncidentState) => isFiring(state) || state === "acked";

export class Incident extends DurableObject<Env> {
	private flushing: Promise<void> = Promise.resolve();

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS buckets (second INTEGER PRIMARY KEY, count INTEGER NOT NULL)"
		);
		ctx.storage.sql.exec(
			"CREATE TABLE IF NOT EXISTS outbox (seq INTEGER PRIMARY KEY AUTOINCREMENT, message TEXT NOT NULL)"
		);
	}

	async record(input: RecordInput): Promise<RecordResult> {
		const at = now();
		const s = this.load() ?? this.create(input, at);
		Object.assign(s, { incident: input.incident, rule: input.rule, muted: input.muted });
		if (s.state === "expired") this.setState(s, "observing");

		let added = 0;
		for (const event of input.events) {
			const second = Math.min(event.timestamp, at);
			if (!isActive(s.state) && !(s.resolvedAt !== undefined && second < s.resolvedAt)) {
				this.ctx.storage.sql.exec(
					"INSERT INTO buckets VALUES (?, ?) ON CONFLICT (second) DO UPDATE SET count = count + excluded.count",
					second,
					event.count
				);
			}
			added += event.count;
			s.firstSeenAt = Math.min(s.firstSeenAt, second);
			s.lastSeenAt = Math.max(s.lastSeenAt, second);
			s.firstSeenVersion ??= event.version;
			s.error = event.error ?? s.error;
		}
		s.total += added;

		if (isActive(s.state)) {
			s.count += added;
			this.notifyIfStillFiring(s, at);
		} else {
			this.openIfOverThreshold(s, at);
		}

		this.save(s);
		await this.flush();
		return { incidentId: s.id, state: s.state, needsSample: s.sampleKey === undefined };
	}

	async attachSample(key: string): Promise<void> {
		const s = this.load();
		if (!s || s.sampleKey !== undefined) return;
		s.sampleKey = key;
		s.dirty = true;
		this.save(s);
		await this.flush();
	}

	async ack(): Promise<boolean> {
		const s = this.load();
		if (!s || !isFiring(s.state)) return false;
		this.setState(s, "acked");
		this.save(s);
		await this.flush();
		return true;
	}

	async resolve(): Promise<boolean> {
		const s = this.load();
		if (!s || !isActive(s.state)) return false;
		this.setState(s, "resolved");
		s.resolvedAt = now();
		this.ctx.storage.sql.exec("DELETE FROM buckets");
		this.save(s);
		await this.flush();
		return true;
	}

	async alarm(): Promise<void> {
		const s = this.load();
		if (!s) return;
		const at = now();
		if (s.state === "observing" && at >= s.lastSeenAt + OBSERVING_EXPIRY_SEC) {
			this.setState(s, "expired");
		} else if (isActive(s.state) && at >= s.lastSeenAt + s.rule.resolveAfterMin * 60) {
			this.setState(s, "resolved");
			this.notify(s, "resolved", at);
			this.ctx.storage.sql.exec("DELETE FROM buckets");
		} else {
			this.notifyIfStillFiring(s, at);
		}
		this.save(s);
		await this.flush();
	}

	private load(): Stored | undefined {
		return this.ctx.storage.kv.get<Stored>("incident");
	}

	private save(s: Stored): void {
		this.ctx.storage.kv.put("incident", s);
	}

	private create({ incident, rule, muted }: RecordInput, at: number): Stored {
		return {
			id: crypto.randomUUID(),
			incident,
			rule,
			muted,
			state: "observing",
			total: 0,
			count: 0,
			since: at,
			firstSeenAt: at,
			lastSeenAt: 0,
			notifiedAt: 0,
			notifiedCount: 0,
			syncedAt: 0,
			syncedTotal: 0,
			dirty: true,
			retries: 0,
		};
	}

	private setState(s: Stored, state: IncidentState): void {
		s.state = state;
		s.dirty = true;
	}

	private openIfOverThreshold(s: Stored, at: number): void {
		const { sql } = this.ctx.storage;
		sql.exec("DELETE FROM buckets WHERE second <= ?", at - s.rule.windowMin * 60);
		const { count, since } = sql
			.exec<{ count: number; since: number }>(
				"SELECT COALESCE(SUM(count), 0) AS count, COALESCE(MIN(second), 0) AS since FROM buckets"
			)
			.one();
		if (!s.rule.enabled || count < s.rule.count) return;
		const transition = s.state === "resolved" ? "regressed" : "open";
		s.count = count;
		s.since = since;
		this.setState(s, transition);
		this.notify(s, transition, at);
	}

	private notifyIfStillFiring(s: Stored, at: number): void {
		if (!isFiring(s.state) || !s.rule.enabled || s.count <= s.notifiedCount) return;
		if (at >= s.notifiedAt + s.rule.cooldownMin * 60) this.notify(s, "still_firing", at);
	}

	private notify(s: Stored, transition: Transition, at: number): void {
		s.notifiedAt = at;
		s.notifiedCount = s.count;
		if (s.muted) return;
		const message: NotificationMessage = {
			id: crypto.randomUUID(),
			transition,
			at,
			incident: {
				...s.incident,
				id: s.id,
				count: s.count,
				since: s.since,
				firstSeenAt: s.firstSeenAt,
				lastSeenAt: s.lastSeenAt,
				firstSeenVersion: s.firstSeenVersion,
				error: s.error,
			},
			hourlyCap: s.rule.hourlyCap,
		};
		this.ctx.storage.sql.exec("INSERT INTO outbox (message) VALUES (?)", JSON.stringify(message));
	}

	private flush(): Promise<void> {
		this.flushing = this.flushing.catch(() => {}).then(() => this.syncAndSend());
		return this.flushing;
	}

	private async syncAndSend(): Promise<void> {
		try {
			const s = this.load();
			if (s && (s.dirty || this.syncIsDue(s)) && !(await this.syncToD1(s))) {
				await this.forget();
				return;
			}
			for (const { seq, message } of this.pending()) {
				await this.env.NOTIFICATIONS.send(JSON.parse(message));
				this.ctx.storage.sql.exec("DELETE FROM outbox WHERE seq = ?", seq);
			}
			this.settle((latest) => {
				latest.retries = 0;
				latest.retryAt = undefined;
			});
		} catch (err) {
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
		await this.scheduleAlarm();
	}

	private async forget(): Promise<void> {
		this.ctx.storage.kv.delete("incident");
		this.ctx.storage.sql.exec("DELETE FROM buckets");
		this.ctx.storage.sql.exec("DELETE FROM outbox");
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

	private syncIsDue(s: Stored): boolean {
		return isActive(s.state) && s.total > s.syncedTotal && now() >= s.syncedAt + SYNC_INTERVAL_SEC;
	}

	private async syncToD1(s: Stored): Promise<boolean> {
		const at = now();
		const row = await this.env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
				first_seen_at, last_seen_at, first_seen_version, sample_r2_key, updated_at)
			SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13
			WHERE EXISTS (SELECT 1 FROM services WHERE org_id = ?2 AND id = ?3)
			ON CONFLICT (org_id, service_id, environment, fingerprint) DO UPDATE SET
				title = excluded.title, state = excluded.state, count = excluded.count,
				last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at,
				sample_r2_key = COALESCE(excluded.sample_r2_key, sample_r2_key)
			RETURNING id`
		)
			.bind(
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
				at
			)
			.first<{ id: string }>();
		if (!row) return false;
		this.settle((latest) => {
			latest.id = row.id;
			latest.syncedAt = at;
			latest.syncedTotal = s.total;
			latest.dirty = latest.state !== s.state || latest.sampleKey !== s.sampleKey;
		});
		return true;
	}

	private async scheduleAlarm(): Promise<void> {
		const s = this.load();
		if (!s) return;
		const due: number[] = [];
		if (s.retryAt !== undefined) due.push(s.retryAt);
		if (s.state === "observing") due.push(s.lastSeenAt + OBSERVING_EXPIRY_SEC);
		if (isActive(s.state)) {
			due.push(s.lastSeenAt + s.rule.resolveAfterMin * 60);
			if (s.retries === 0 && s.total > s.syncedTotal) due.push(s.syncedAt + SYNC_INTERVAL_SEC);
			if (isFiring(s.state) && s.rule.enabled && s.count > s.notifiedCount) {
				due.push(s.notifiedAt + s.rule.cooldownMin * 60);
			}
		}
		if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due) * 1000);
		else await this.ctx.storage.deleteAlarm();
	}
}
