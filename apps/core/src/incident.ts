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
// About a day, at up to an hour apart.
const MAX_RETRIES = 30;
const MAX_AGE_SEC = 7 * 24 * 60 * 60;
// Gaps after the first reminder of an open alert, and after each reminder once acknowledged.
const OPEN_GAPS_MIN = [60, 120, 300];
const ACKED_GAPS_MIN = [60, 120, 300, 24 * 60];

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
	openedAt?: number;
	reminders?: number;
	ackedAt?: number;
	ackedBy?: string;
}

const now = () => Math.floor(Date.now() / 1000);
const isFiring = (state: IncidentState) => state === "open" || state === "regressed";
const isActive = (state: IncidentState) => isFiring(state) || state === "acked";

function reminderGapMin({ state, rule, reminders = 0 }: Stored): number {
	if (state === "acked") {
		return Math.max(rule.cooldownMin, ACKED_GAPS_MIN[Math.min(reminders, 3)]);
	}
	if (reminders === 0) return rule.cooldownMin;
	return Math.max(rule.cooldownMin, OPEN_GAPS_MIN[Math.min(reminders, 3) - 1]);
}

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
		const bucketed: number[] = [];
		for (const event of input.events) {
			// A time this far out means a wrong clock, so the error must still be able to alert.
			const wrong = event.timestamp > at || event.timestamp < at - MAX_AGE_SEC;
			const second = wrong ? at : event.timestamp;
			if (!isActive(s.state) && !(s.resolvedAt !== undefined && second < s.resolvedAt)) {
				this.ctx.storage.sql.exec(
					"INSERT INTO buckets VALUES (?, ?) ON CONFLICT (second) DO UPDATE SET count = count + excluded.count",
					second,
					event.count
				);
				bucketed.push(second);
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
		} else if (bucketed.length > 0) {
			this.openIfOverThreshold(s, at, Math.min(...bucketed), Math.max(...bucketed));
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

	async ack(by?: string): Promise<boolean> {
		const s = this.load();
		if (!s || !isFiring(s.state)) return false;
		this.setState(s, "acked");
		const at = now();
		Object.assign(s, {
			ackedAt: at,
			ackedBy: by,
			reminders: 0,
			notifiedAt: at,
			notifiedCount: s.count,
		});
		this.save(s);
		await this.flush();
		return true;
	}

	async resolve(): Promise<boolean> {
		const s = this.load();
		if (!s || !isActive(s.state)) return false;
		this.markResolved(s, now());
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
		} else if (isActive(s.state) && at >= this.resolveDueAt(s)) {
			this.markResolved(s, at);
			this.notify(s, "resolved", at);
		} else {
			this.notifyIfStillFiring(s, at);
		}
		this.save(s);
		await this.flush();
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

	private markResolved(s: Stored, at: number): void {
		this.setState(s, "resolved");
		s.resolvedAt = at;
		this.ctx.storage.sql.exec("DELETE FROM buckets");
	}

	// A late error can open an alert whose last error is already old.
	private resolveDueAt(s: Stored): number {
		return Math.max(s.lastSeenAt, s.openedAt ?? 0) + s.rule.resolveAfterMin * 60;
	}

	private openIfOverThreshold(s: Stored, at: number, from: number, to: number): void {
		const { sql } = this.ctx.storage;
		sql.exec("DELETE FROM buckets WHERE second < ?", at - MAX_AGE_SEC);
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
		if (!found) return;
		const { since } = found;
		const { count } = sql
			.exec<{ count: number }>("SELECT SUM(count) AS count FROM buckets WHERE second >= ?", since)
			.one();
		const transition = s.state === "resolved" ? "regressed" : "open";
		s.count = count;
		s.since = since;
		s.openedAt = at;
		this.setState(s, transition);
		this.notify(s, transition, at);
	}

	private notifyIfStillFiring(s: Stored, at: number): void {
		if (!isActive(s.state) || !s.rule.enabled || s.count <= s.notifiedCount) return;
		if (at >= s.notifiedAt + reminderGapMin(s) * 60) this.notify(s, "still_firing", at);
	}

	private notify(s: Stored, transition: Transition, at: number): void {
		s.notifiedAt = at;
		s.notifiedCount = s.count;
		s.reminders = transition === "still_firing" ? (s.reminders ?? 0) + 1 : 0;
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
			reminder:
				transition === "still_firing"
					? {
							nextInMin: reminderGapMin(s),
							acked: s.state === "acked" ? { by: s.ackedBy, at: s.ackedAt } : undefined,
						}
					: undefined,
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
			const retries = this.load()?.retries ?? 0;
			if (retries === 0 || retries >= MAX_RETRIES) await reportSelf(this.env, "incident", err);
			else console.error("flushing an incident failed", { err: String(err) });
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
				first_seen_at = MIN(first_seen_at, excluded.first_seen_at),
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
			due.push(this.resolveDueAt(s));
			if (s.retries === 0 && s.total > s.syncedTotal) due.push(s.syncedAt + SYNC_INTERVAL_SEC);
			if (s.rule.enabled && s.count > s.notifiedCount) {
				due.push(s.notifiedAt + reminderGapMin(s) * 60);
			}
		}
		if (due.length > 0) await this.ctx.storage.setAlarm(Math.min(...due) * 1000);
		else await this.ctx.storage.deleteAlarm();
	}
}
