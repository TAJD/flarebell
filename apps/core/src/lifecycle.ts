// What happens to an alert, as plain functions of the alert and the time. They change the alert
// they are given and return what to email; incident.ts stores, sends and sets timers.

import type { IncidentState } from "./db/schema";
import type {
	IncidentEvent,
	IncidentIdentity,
	KnownVersion,
	NewInVersion,
	NotificationMessage,
	RecordInput,
	RuleConfig,
	Transition,
	VersionAge,
	WebhookEventType,
} from "./incident-types";

const OBSERVING_EXPIRY_SEC = 30 * 60;
const MAX_AGE_SEC = 7 * 24 * 60 * 60;
const NEW_VERSION_SEC = 24 * 60 * 60;
// Gaps after the first reminder of an open alert, and after each reminder once acknowledged.
const OPEN_GAPS_MIN = [60, 120, 300];
const ACKED_GAPS_MIN = [60, 120, 300, 24 * 60];
const QUIET_GAP_MIN = 24 * 60;
// The bucket deletes a sample 30 days after it was last written, so writing it again keeps it.
const SAMPLE_RENEW_SEC = 7 * 24 * 60 * 60;
const SAMPLE_RETRY_SEC = 24 * 60 * 60;
/** How long a resolved alert keeps its last error. */
const ERROR_KEPT_SEC = 30 * 24 * 60 * 60;
/** `mutedUntil` of an alert muted until someone unmutes it, so that every check is one comparison. */
export const UNTIL_UNMUTED = 253_402_300_799;

/** The part of a stored alert that the decisions read and change. */
export interface Alert {
	rule: RuleConfig;
	state: IncidentState;
	total: number;
	count: number;
	since: number;
	firstSeenAt: number;
	lastSeenAt: number;
	firstSeenVersion?: NotificationMessage["incident"]["firstSeenVersion"];
	newInVersion?: NewInVersion;
	error?: NotificationMessage["incident"]["error"];
	notifiedAt: number;
	notifiedCount: number;
	/** The D1 copy is out of date. */
	dirty: boolean;
	resolvedAt?: number;
	/** Who resolved it. Present but undefined when it resolved itself. */
	resolvedBy?: string;
	/** What undo puts back. Only kept when a person resolved it. */
	resolvedFrom?: { state: IncidentState; total: number };
	openedAt?: number;
	reminders?: number;
	ackedAt?: number;
	ackedBy?: string;
	/** Where the sample shown on the alert's page is stored. */
	sampleKey?: string;
	/** Missing on alerts saved by v0.3.0 and earlier. */
	sampleSavedAt?: number;
	sampleRetryAt?: number;
	/** Not `muted`, which is about the environment. No email is sent until then. */
	mutedUntil?: number;
	mutedBy?: string;
	/** The mute has ended, so the next new error is emailed at once. */
	tellNext?: boolean;
}

/** A notification without the ids and names that say which alert it is about. */
export type Email = Pick<
	NotificationMessage,
	"transition" | "at" | "hourlyCap" | "firstError" | "reminder"
> & {
	incident: Omit<NotificationMessage["incident"], keyof IncidentIdentity | "id">;
};

export interface Received {
	/** Errors that still have to be counted towards the rule. */
	uncounted: { second: number; count: number }[];
	email?: Email;
}

const isFiring = (state: IncidentState) => state === "open" || state === "regressed";
export const isActive = (state: IncidentState) => isFiring(state) || state === "acked";

/** What the alert has just done by itself. A person's resolve or undo is in the audit log. */
export function momentOf(
	before: IncidentState,
	after: IncidentState
): "open" | "regressed" | "resolved" | undefined {
	if (isActive(before)) return after === "resolved" ? after : undefined;
	if (after === "open" || after === "regressed") return after;
}

/**
 * What a team's webhooks are told of a change, if anything. `alert` is as it is afterwards, and
 * `email` what the change has to email.
 */
export function webhookEvent(
	before: IncidentState,
	alert: Pick<Alert, "state" | "mutedUntil">,
	email?: Transition
): WebhookEventType | undefined {
	const type = eventOf(before, alert.state, email);
	// Muted, only what ends the matter is told, so nothing stays open at the receiver.
	const told = type === "alert.acknowledged" || type === "alert.resolved";
	return alert.mutedUntil === undefined || told ? type : undefined;
}

function eventOf(
	before: IncidentState,
	after: IncidentState,
	email: Transition | undefined
): WebhookEventType | undefined {
	// Back from resolved: the error came back, or a person undid the resolve.
	if (before === "resolved") return isActive(after) ? "alert.reopened" : undefined;
	if (!isActive(before)) return isActive(after) ? "alert.opened" : undefined;
	if (after === "resolved") return "alert.resolved";
	if (after === "acked" && before !== "acked") return "alert.acknowledged";
	if (email === "still_firing") return "alert.still_failing";
	if (email === "still_open") return "alert.still_open";
}

export const newAlert = (rule: RuleConfig, at: number): Alert => ({
	rule,
	state: "observing",
	total: 0,
	count: 0,
	since: at,
	firstSeenAt: at,
	lastSeenAt: 0,
	notifiedAt: 0,
	notifiedCount: 0,
	dirty: true,
});

// A time this far out means a wrong clock, so the error must still be able to alert.
export const errorTime = (timestamp: number, at: number) =>
	timestamp > at || timestamp < at - MAX_AGE_SEC ? at : timestamp;

/** By when each was made, if both say, and otherwise by when each was first heard from. */
export function isOlderVersion(a: VersionAge, b: VersionAge): boolean {
	if (a.createdAt !== undefined && b.createdAt !== undefined) return a.createdAt < b.createdAt;
	return a.heardAt !== undefined && b.heardAt !== undefined && a.heardAt < b.heardAt;
}

/**
 * The mark for an error seen for the first time in `events`: they all come from one version,
 * which is newer than every other known one, and was first heard from less than a day before.
 */
export function newVersionMark(
	events: Pick<IncidentEvent, "timestamp" | "version">[],
	known: KnownVersion[],
	at: number
): NewInVersion | undefined {
	const id = events[0]?.version?.id;
	const version = known.find((v) => v.id === id);
	if (!version || events.some((e) => e.version?.id !== id)) return;
	const others = known.filter((v) => v !== version);
	if (others.length === 0 || !others.every((v) => isOlderVersion(v, version))) return;
	const errorAt = Math.min(...events.map((e) => errorTime(e.timestamp, at)));
	if (errorAt - version.heardAt >= NEW_VERSION_SEC) return;
	return { ...version, errorAt };
}

export function receive(
	alert: Alert,
	{
		rule,
		events,
		newInVersion,
		versions,
	}: Pick<RecordInput, "rule" | "events" | "newInVersion" | "versions">,
	at: number
): Received {
	settleMute(alert, at);
	alert.rule = rule;
	if (alert.state === "expired") setState(alert, "observing");

	const mark = alert.newInVersion;
	// Only an alert that has received nothing has no errors counted.
	if (alert.total === 0) {
		if (newInVersion) alert.newInVersion = newInVersion;
	} else if (mark && versions?.some((v) => v.id !== mark.id && isOlderVersion(v, mark))) {
		// An older version fails the same way, so the new one didn't bring it.
		delete alert.newInVersion;
		alert.dirty = true;
	}

	let added = 0;
	const uncounted: Received["uncounted"] = [];
	for (const event of events) {
		const second = errorTime(event.timestamp, at);
		const resolvedSince = alert.resolvedAt !== undefined && second < alert.resolvedAt;
		if (!isActive(alert.state) && !resolvedSince) {
			uncounted.push({ second, count: event.count });
		}
		added += event.count;
		alert.firstSeenAt = Math.min(alert.firstSeenAt, second);
		alert.lastSeenAt = Math.max(alert.lastSeenAt, second);
		alert.firstSeenVersion ??= event.version;
		alert.error = event.error ?? alert.error;
	}
	alert.total += added;

	if (!isActive(alert.state)) return { uncounted };
	alert.count += added;
	return { uncounted, email: remind(alert, at) };
}

/** Counts older than this can't open an alert. */
export const oldestCounted = (at: number) => at - MAX_AGE_SEC;

/** The rule has been met by `count` errors since `since`. */
export function open(
	alert: Alert,
	{ since, count }: { since: number; count: number },
	at: number
): Email | undefined {
	if (isActive(alert.state)) return;
	const transition = alert.state === "resolved" ? "regressed" : "open";
	alert.count = count;
	alert.since = since;
	alert.openedAt = at;
	// So that the page shows the error that opened it, not an old or deleted one.
	forgetSample(alert);
	setState(alert, transition);
	return notify(alert, transition, at);
}

export function acknowledge(alert: Alert, by: string | undefined, at: number): boolean {
	settleMute(alert, at);
	if (!isFiring(alert.state)) return false;
	setState(alert, "acked");
	Object.assign(alert, {
		ackedAt: at,
		ackedBy: by,
		reminders: 0,
		notifiedAt: at,
		notifiedCount: alert.count,
	});
	delete alert.tellNext;
	return true;
}

/** A person resolves it. An alert that resolves itself has no undo. */
export function resolve(alert: Alert, at: number, by?: string): boolean {
	settleMute(alert, at);
	if (!isActive(alert.state)) return false;
	const resolvedFrom = { state: alert.state, total: alert.total };
	end(alert, at, by);
	alert.resolvedFrom = resolvedFrom;
	return true;
}

/** Puts a resolved alert back as if it hadn't been, without an email. */
export function undoResolve(alert: Alert, at: number): boolean {
	settleMute(alert, at);
	const from = alert.resolvedFrom;
	if (alert.state !== "resolved" || !from) return false;
	setState(alert, from.state);
	alert.count += alert.total - from.total;
	delete alert.resolvedFrom;
	delete alert.resolvedAt;
	delete alert.resolvedBy;
	// The quiet time starts again, or an alert quiet for long enough would resolve at once.
	alert.openedAt = at;
	// A reminder that fell due meanwhile waits its full gap.
	if (reached(reminderDueAt(alert), at)) alert.notifiedAt = at;
	return true;
}

/** `seconds` is null to mute until someone unmutes it. False if it is muted already. */
export function mute(
	alert: Alert,
	seconds: number | null,
	by: string | undefined,
	at: number
): boolean {
	settleMute(alert, at);
	if (alert.mutedUntil !== undefined) return false;
	if (!isActive(alert.state) && alert.state !== "resolved") return false;
	alert.mutedUntil = seconds === null ? UNTIL_UNMUTED : at + seconds;
	alert.mutedBy = by;
	delete alert.tellNext;
	alert.dirty = true;
	return true;
}

export function unmute(alert: Alert, at: number): boolean {
	settleMute(alert, at);
	if (alert.mutedUntil === undefined) return false;
	endMute(alert, at);
	return true;
}

function settleMute(alert: Alert, at: number): void {
	const { mutedUntil } = alert;
	if (mutedUntil !== undefined && at >= mutedUntil) endMute(alert, mutedUntil);
}

/** Errors counted so far count as told, and quiet reminders start again from the end. */
function endMute(alert: Alert, at: number): void {
	delete alert.mutedUntil;
	delete alert.mutedBy;
	alert.dirty = true;
	if (!isActive(alert.state)) return;
	alert.notifiedAt = at;
	alert.notifiedCount = alert.count;
	alert.tellNext = true;
}

function end(alert: Alert, at: number, by?: string): void {
	setState(alert, "resolved");
	delete alert.resolvedFrom;
	alert.resolvedAt = at;
	alert.resolvedBy = by;
	delete alert.tellNext;
	// Due once more, so that its 30 days start now.
	if (alert.sampleKey !== undefined) alert.sampleSavedAt ??= 0;
	delete alert.sampleRetryAt;
}

export function sampleSaved(alert: Alert, at: number): void {
	alert.sampleSavedAt = at;
	delete alert.sampleRetryAt;
}

export function sampleNotSaved(alert: Alert, at: number): void {
	alert.sampleRetryAt = at + SAMPLE_RETRY_SEC;
}

export function forgetSample(alert: Alert): void {
	delete alert.sampleKey;
	delete alert.sampleSavedAt;
	delete alert.sampleRetryAt;
}

/** The key of the sample to write again now, if any. */
export const sampleToRenew = (alert: Alert, at: number) =>
	reached(sampleDueAt(alert), at) ? alert.sampleKey : undefined;

/** Whether an alert is over, and was last seen and resolved before `time`, so it can be deleted. */
export function isOldAndOver(alert: Alert, time: number): boolean {
	const { state, lastSeenAt, resolvedAt = 0 } = alert;
	// Deleted, its next error would email.
	if (alert.mutedUntil !== undefined) return false;
	if (state !== "resolved" && state !== "expired") return false;
	// D1 has no resolve time for an alert resolved before the upgrade, which has no resolvedBy.
	// Refusing on a time D1 can't show would have the same row picked on every run.
	return lastSeenAt < time && (!("resolvedBy" in alert) || resolvedAt < time);
}

/** Does whatever has fallen due. A "resolved" email means the alert has just resolved itself. */
export function tick(alert: Alert, at: number): Email | undefined {
	settleMute(alert, at);
	if (reached(errorDueAt(alert), at)) {
		delete alert.error;
		// D1 has a copy of the message.
		alert.dirty = true;
	}
	if (reached(expiryDueAt(alert), at)) {
		delete alert.error;
		setState(alert, "expired");
		return;
	}
	if (reached(resolveDueAt(alert), at)) {
		end(alert, at);
		return notify(alert, "resolved", at);
	}
	return remind(alert, at);
}

const expiryDueAt = ({ state, lastSeenAt }: Alert) =>
	state === "observing" ? lastSeenAt + OBSERVING_EXPIRY_SEC : undefined;

const errorDueAt = ({ state, error, resolvedAt = 0 }: Alert) =>
	state === "resolved" && error ? resolvedAt + ERROR_KEPT_SEC : undefined;

function sampleDueAt(alert: Alert): number | undefined {
	const { state, sampleKey, sampleSavedAt, sampleRetryAt = 0, resolvedAt = 0 } = alert;
	if (sampleKey === undefined) return;
	if (isActive(state)) {
		return Math.max((sampleSavedAt ?? 0) + SAMPLE_RENEW_SEC, sampleRetryAt);
	}
	// Unset on an alert resolved before the upgrade, whose sample must not be kept any longer.
	if (state === "resolved" && sampleSavedAt !== undefined && sampleSavedAt < resolvedAt) {
		return Math.max(resolvedAt, sampleRetryAt);
	}
}

export function resolveDueAt({ state, rule, lastSeenAt, openedAt }: Alert): number | undefined {
	if (!isActive(state) || rule.autoResolve === false) return;
	// A late error can open an alert whose last error is already old.
	return Math.max(lastSeenAt, openedAt ?? 0) + rule.resolveAfterMin * 60;
}

export function reminderDueAt(alert: Alert): number | undefined {
	const { state, rule, notifiedAt, mutedUntil } = alert;
	if (!isActive(state) || !rule.enabled || mutedUntil !== undefined) return;
	if (!hasNewErrors(alert)) {
		const due = notifiedAt + quietGapMin(rule) * 60;
		const ends = resolveDueAt(alert);
		// Not worth sending to say an alert is still open when it is about to end by itself.
		return ends !== undefined && ends <= due + QUIET_GAP_MIN * 60 ? undefined : due;
	}
	return alert.tellNext ? notifiedAt : notifiedAt + reminderGapMin(alert) * 60;
}

const muteDueAt = ({ mutedUntil }: Alert) =>
	mutedUntil === UNTIL_UNMUTED ? undefined : mutedUntil;

export function nextDueAt(alert: Alert): number | undefined {
	const due = [
		expiryDueAt(alert),
		resolveDueAt(alert),
		reminderDueAt(alert),
		sampleDueAt(alert),
		errorDueAt(alert),
		muteDueAt(alert),
	].filter((at) => at !== undefined);
	return due.length > 0 ? Math.min(...due) : undefined;
}

const reached = (due: number | undefined, at: number) => due !== undefined && at >= due;

function reminderGapMin({ state, rule, reminders = 0 }: Alert): number {
	if (state === "acked") {
		return Math.max(rule.cooldownMin, ACKED_GAPS_MIN[Math.min(reminders, 3)]);
	}
	if (reminders === 0) return rule.cooldownMin;
	return Math.max(rule.cooldownMin, OPEN_GAPS_MIN[Math.min(reminders, 3) - 1]);
}

const hasNewErrors = ({ count, notifiedCount }: Alert) => count > notifiedCount;

// No gap is shorter than the rule's cooldown.
const quietGapMin = (rule: RuleConfig) => Math.max(rule.cooldownMin, QUIET_GAP_MIN);

function setState(alert: Alert, state: IncidentState): void {
	alert.state = state;
	alert.dirty = true;
}

function remind(alert: Alert, at: number): Email | undefined {
	if (!reached(reminderDueAt(alert), at)) return;
	return notify(alert, hasNewErrors(alert) ? "still_firing" : "still_open", at);
}

/** Records that the team has been told, though a muted alert has no email to send. */
function notify(alert: Alert, transition: Transition, at: number): Email | undefined {
	alert.notifiedAt = at;
	alert.notifiedCount = alert.count;
	// A quiet reminder leaves the gaps for new errors where they were.
	if (transition === "still_firing") alert.reminders = (alert.reminders ?? 0) + 1;
	else if (transition !== "still_open") alert.reminders = 0;
	delete alert.tellNext;
	if (alert.mutedUntil !== undefined) return;
	// No quiet reminder follows this one.
	const last = transition === "still_open" && reminderDueAt(alert) === undefined;
	return {
		transition,
		at,
		incident: {
			count: alert.count,
			since: alert.since,
			firstSeenAt: alert.firstSeenAt,
			lastSeenAt: alert.lastSeenAt,
			firstSeenVersion: alert.firstSeenVersion,
			newInVersion: alert.newInVersion,
			error: alert.error,
		},
		hourlyCap: alert.rule.hourlyCap,
		reminder:
			transition === "still_firing" || transition === "still_open"
				? {
						nextInMin:
							transition === "still_open" ? quietGapMin(alert.rule) : reminderGapMin(alert),
						acked: alert.state === "acked" ? { by: alert.ackedBy, at: alert.ackedAt } : undefined,
						resolvesAt: last ? resolveDueAt(alert) : undefined,
					}
				: undefined,
	};
}
