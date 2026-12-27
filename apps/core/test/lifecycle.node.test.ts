import { describe, expect, it } from "vitest";
import type { IncidentState } from "../src/db/schema";
import type { IncidentEvent, RuleConfig, Transition } from "../src/incident-types";
import {
	type Alert,
	acknowledge,
	isOldAndOver,
	mute,
	newAlert,
	nextDueAt,
	oldestCounted,
	open,
	receive,
	reminderDueAt,
	resolve,
	resolveDueAt,
	sampleNotSaved,
	sampleSaved,
	sampleToRenew,
	tick,
	UNTIL_UNMUTED,
	undoResolve,
	unmute,
	webhookEvent,
} from "../src/lifecycle";

const T = 1_800_000_000;
const MIN = 60;
const RULE: RuleConfig = {
	count: 5,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};

const STATES: IncidentState[] = ["observing", "open", "acked", "resolved", "regressed", "expired"];

/** An alert with 10 errors, 3 of them since the last email, everything having happened at T. */
const alert = (state: IncidentState, extra: Partial<Alert> = {}): Alert => ({
	...newAlert(RULE, T),
	state,
	total: 10,
	count: 10,
	lastSeenAt: T,
	notifiedAt: T,
	notifiedCount: 7,
	dirty: false,
	reminders: 0,
	...(state === "resolved" && { resolvedAt: T }),
	...extra,
});

const errors = (timestamp: number, count = 1, extra: Partial<IncidentEvent> = {}) => ({
	rule: RULE,
	events: [{ count, timestamp, ...extra }],
});

describe("a new alert", () => {
	it("is observing, has nothing counted and needs copying to D1", () => {
		expect(newAlert(RULE, T)).toEqual({
			rule: RULE,
			state: "observing",
			total: 0,
			count: 0,
			since: T,
			firstSeenAt: T,
			lastSeenAt: 0,
			notifiedAt: 0,
			notifiedCount: 0,
			dirty: true,
		});
	});
});

describe("receive", () => {
	it.each([
		["observing", "observing", true, undefined],
		["open", "open", false, "still_firing"],
		["acked", "acked", false, "still_firing"],
		["resolved", "resolved", true, undefined],
		["regressed", "regressed", false, "still_firing"],
		["expired", "observing", true, undefined],
	] as const)("on a %s alert", (state, after, counts, email) => {
		const a = alert(state);
		const at = T + 24 * 60 * MIN;
		const got = receive(a, errors(at, 2), at);
		expect(a.state).toBe(after);
		expect(a.total).toBe(12);
		expect(a.lastSeenAt).toBe(at);
		expect(a.count).toBe(counts ? 10 : 12);
		expect(got.uncounted).toEqual(counts ? [{ second: at, count: 2 }] : []);
		expect(got.email?.transition).toBe(email);
		expect(a.dirty).toBe(state === "expired");
	});

	it("takes the new rule before deciding", () => {
		const a = alert("open");
		const rule = { ...RULE, enabled: false };
		expect(receive(a, { ...errors(T + 3600), rule }, T + 3600).email).toBeUndefined();
		expect(a.rule).toBe(rule);
	});

	it.each([
		["in the future", T + 1],
		["over 7 days old", oldestCounted(T) - 1],
	])("uses the arrival time for an error %s", (_, timestamp) => {
		const a = newAlert(RULE, T);
		expect(receive(a, errors(timestamp), T).uncounted).toEqual([{ second: T, count: 1 }]);
		expect(a.lastSeenAt).toBe(T);
	});

	it("keeps the time of an error exactly 7 days old, and moves first seen back", () => {
		const a = newAlert(RULE, T);
		receive(a, errors(oldestCounted(T)), T);
		expect(a).toMatchObject({ firstSeenAt: oldestCounted(T), lastSeenAt: oldestCounted(T) });
	});

	it("leaves out errors from before a resolve, but not from the same second", () => {
		const a = alert("resolved");
		const events = [T - 1, T].map((timestamp) => ({ count: 1, timestamp }));
		expect(receive(a, { rule: RULE, events }, T + 5).uncounted).toEqual([{ second: T, count: 1 }]);
		expect(a.total).toBe(12);
	});

	it("keeps the first version and the latest error", () => {
		const a = newAlert(RULE, T);
		const first = { name: "Error", message: "first" };
		receive(a, errors(T, 1, { version: { id: "v1" }, error: first }), T);
		receive(a, errors(T, 1, { version: { id: "v2" } }), T);
		expect(a).toMatchObject({ firstSeenVersion: { id: "v1" }, error: first });
	});
});

describe("open", () => {
	const crossing = { since: T - 100, count: 6 };

	it.each([
		["observing", "open"],
		["resolved", "regressed"],
		["expired", "open"],
	] as const)("opens a %s alert as %s", (state, transition) => {
		const a = alert(state, { reminders: 3 });
		expect(open(a, crossing, T + 1)).toEqual({
			transition,
			at: T + 1,
			incident: {
				count: 6,
				since: T - 100,
				firstSeenAt: T,
				lastSeenAt: T,
				firstSeenVersion: undefined,
				error: undefined,
			},
			hourlyCap: 20,
			reminder: undefined,
		});
		expect(a).toMatchObject({
			state: transition,
			openedAt: T + 1,
			dirty: true,
			notifiedAt: T + 1,
			notifiedCount: 6,
			reminders: 0,
		});
	});

	it.each(["open", "acked", "regressed"] as const)("leaves a %s alert alone", (state) => {
		const a = alert(state);
		expect(open(a, crossing, T + 1)).toBeUndefined();
		expect(a).toEqual(alert(state));
	});
});

describe.each(STATES)("a person's actions on a %s alert", (state) => {
	const firing = state === "open" || state === "regressed";
	const active = firing || state === "acked";

	it("acknowledge", () => {
		const a = alert(state, { reminders: 2 });
		expect(acknowledge(a, "sam@example.com", T + 1)).toBe(firing);
		expect(a).toEqual(
			firing
				? {
						...alert(state),
						state: "acked",
						dirty: true,
						ackedAt: T + 1,
						ackedBy: "sam@example.com",
						reminders: 0,
						notifiedAt: T + 1,
						notifiedCount: 10,
					}
				: alert(state, { reminders: 2 })
		);
	});

	it("resolve", () => {
		const a = alert(state);
		expect(resolve(a, T + 1)).toBe(active);
		expect(a).toEqual(
			active
				? {
						...alert(state),
						state: "resolved",
						resolvedAt: T + 1,
						resolvedFrom: { state, total: 10 },
						dirty: true,
					}
				: alert(state)
		);
	});
});

describe("tick", () => {
	it.each([
		["observing", 30, "expired", undefined],
		["open", 60, "resolved", "resolved"],
		["acked", 60, "resolved", "resolved"],
		["regressed", 60, "resolved", "resolved"],
		["resolved", 10_000, "resolved", undefined],
		["expired", 10_000, "expired", undefined],
	] as const)("ends a %s alert after %i quiet minutes", (state, minutes, after, email) => {
		const early = alert(state, { notifiedCount: 10 });
		expect(tick(early, T + minutes * MIN - 1)).toBeUndefined();
		expect(early.state).toBe(state);

		const due = alert(state, { notifiedCount: 10 });
		expect(tick(due, T + minutes * MIN)?.transition).toBe(email);
		expect(due.state).toBe(after);
		expect(due.dirty).toBe(after !== state);
	});

	it("resolves rather than reminds when both are due", () => {
		const a = alert("open");
		expect(tick(a, T + 3600)).toMatchObject({ transition: "resolved", reminder: undefined });
		expect(a).toMatchObject({ resolvedAt: T + 3600, reminders: 0, notifiedCount: 10 });
	});

	it.each(STATES)("reminds only an active %s alert", (state) => {
		const a = alert(state, { rule: { ...RULE, resolveAfterMin: 10_000 }, lastSeenAt: T + 3600 });
		const email = tick(a, T + 3600);
		const active = state === "open" || state === "acked" || state === "regressed";
		expect(email?.transition).toBe(active ? "still_firing" : undefined);
	});
});

describe("when things are due", () => {
	const lasting = { ...RULE, resolveAfterMin: 10_000 };

	it.each(STATES)("for a %s alert", (state) => {
		const a = alert(state);
		const active = state === "open" || state === "acked" || state === "regressed";
		const gap = state === "acked" ? 60 : 30;
		expect(resolveDueAt(a)).toBe(active ? T + 3600 : undefined);
		expect(reminderDueAt(a)).toBe(active ? T + gap * MIN : undefined);
		const next = state === "observing" ? T + 30 * MIN : active ? T + gap * MIN : undefined;
		expect(nextDueAt(a)).toBe(next);
	});

	it("counts the resolve time from the opening when the last error is older", () => {
		expect(resolveDueAt(alert("open", { openedAt: T + 100 }))).toBe(T + 100 + 3600);
	});

	it.each(STATES)("never resolves a %s alert with automatic resolving off", (state) => {
		const a = alert(state, { rule: { ...lasting, autoResolve: false } });
		expect(resolveDueAt(a)).toBeUndefined();
		if (state === "observing") return;
		expect(tick(a, T + 365 * 24 * 60 * MIN)?.transition).not.toBe("resolved");
		expect(a.state).toBe(state);
	});

	it.each([{ notifiedCount: 10 }, {}])("has no reminder with the rule off", (extra) => {
		const a = alert("open", { ...extra, rule: { ...RULE, enabled: false } });
		expect(reminderDueAt(a)).toBeUndefined();
		expect(nextDueAt(a)).toBe(T + 3600);
	});

	it.each([
		["open", 30, 1440],
		["acked", 30, 1440],
		["regressed", 30, 1440],
		["open", 2000, 2000],
	] as const)(
		"reminds a quiet %s alert with a %i minute cooldown after %i minutes",
		(state, cooldownMin, gap) => {
			const a = alert(state, {
				rule: { ...lasting, cooldownMin },
				notifiedCount: 10,
				reminders: 2,
			});
			expect(tick(a, T + gap * MIN - 1)).toBeUndefined();
			expect(tick(a, T + gap * MIN)).toMatchObject({
				transition: "still_open",
				reminder: { nextInMin: gap },
			});
			expect(a).toMatchObject({ reminders: 2, notifiedAt: T + gap * MIN });
			expect(reminderDueAt(a)).toBe(T + 2 * gap * MIN);
		}
	);

	it("goes back to the gaps for new errors, where they were", () => {
		const a = alert("open", { rule: lasting, notifiedCount: 10, reminders: 2 });
		const at = T + 24 * 60 * MIN;
		tick(a, at);
		const email = receive(
			a,
			{ rule: lasting, events: [{ count: 1, timestamp: at + 60 }] },
			at + 60
		);
		expect(email.email).toBeUndefined();
		expect(reminderDueAt(a)).toBe(at + 120 * MIN);
	});

	it("resolves rather than reminds a quiet alert when both are due", () => {
		const a = alert("open", { rule: { ...RULE, resolveAfterMin: 1440 }, notifiedCount: 10 });
		expect(tick(a, T + 24 * 60 * MIN)?.transition).toBe("resolved");
	});

	it.each([
		["open", 30, [30, 60, 120, 300, 300, 300]],
		["acked", 30, [60, 120, 300, 1440, 1440, 1440]],
		["regressed", 30, [30, 60, 120, 300, 300, 300]],
		["open", 10, [10, 60, 120, 300, 300, 300]],
		["acked", 10, [60, 120, 300, 1440, 1440, 1440]],
		["open", 360, [360, 360, 360, 360, 360, 360]],
		["acked", 360, [360, 360, 360, 1440, 1440, 1440]],
	] as const)(
		"spaces a %s alert's reminders with a %i minute cooldown",
		(state, cooldownMin, gaps) => {
			const a = alert(state, { rule: { ...lasting, cooldownMin } });
			const seen: number[] = [];
			for (const _ of gaps) {
				const due = reminderDueAt(a) as number;
				expect(tick(a, due - 1)).toBeUndefined();
				const from = a.notifiedAt;
				a.count += 1;
				const email = tick(a, due);
				seen.push((due - from) / MIN);
				a.count += 1;
				expect(email?.reminder?.nextInMin).toBe(((reminderDueAt(a) as number) - due) / MIN);
				a.count -= 1;
				a.notifiedCount = a.count - 1;
			}
			expect(seen).toEqual(gaps);
		}
	);

	it("says who acknowledged in an acknowledged alert's reminder", () => {
		const a = alert("acked", { rule: lasting, ackedBy: "sam@example.com", ackedAt: T });
		expect(tick(a, T + 3600)?.reminder).toEqual({
			nextInMin: 120,
			acked: { by: "sam@example.com", at: T },
		});
	});

	it("starts an alert stored without a reminder count at the first gap", () => {
		const a = alert("open", { reminders: undefined });
		expect(reminderDueAt(a)).toBe(T + 30 * MIN);
		tick(a, T + 30 * MIN);
		expect(a.reminders).toBe(1);
	});
});

describe("a quiet alert that resolves itself", () => {
	const DAY = 24 * 60 * MIN;
	/** Resolves itself `days` days after its last error. */
	const quiet = (days: number, extra: Partial<Alert> = {}) =>
		alert("open", {
			rule: { ...RULE, resolveAfterMin: days * 24 * 60 },
			notifiedCount: 10,
			...extra,
		});

	it.each(["open", "acked", "regressed"] as const)(
		"skips a %s alert's reminder only when it ends within a day of it",
		(state) => {
			const onTheDay = quiet(2, { state });
			expect(reminderDueAt(onTheDay)).toBeUndefined();
			expect(nextDueAt(onTheDay)).toBe(T + 2 * DAY);
			expect(reminderDueAt(quiet(2, { state, lastSeenAt: T + 1 }))).toBe(T + DAY);
		}
	);

	it("says when it resolves once no reminder follows", () => {
		const a = quiet(3);
		expect(tick(a, T + DAY)).toMatchObject({
			transition: "still_open",
			reminder: { nextInMin: 1440, resolvesAt: T + 3 * DAY },
		});
		expect(nextDueAt(a)).toBe(T + 3 * DAY);
		expect(tick(a, T + 2 * DAY)).toBeUndefined();
		expect(tick(a, T + 3 * DAY)?.transition).toBe("resolved");
	});

	it("names the next reminder while there is one", () => {
		const a = quiet(3, { lastSeenAt: T + 1 });
		expect(tick(a, T + DAY)?.reminder?.resolvesAt).toBeUndefined();
		expect(reminderDueAt(a)).toBe(T + 2 * DAY);
	});

	it("is reminded again once its rule no longer ends it that soon", () => {
		for (const change of [{ autoResolve: false }, { resolveAfterMin: 7 * 24 * 60 }]) {
			const a = quiet(2);
			a.rule = { ...a.rule, ...change };
			expect(reminderDueAt(a)).toBe(T + DAY);
		}
	});

	it.each([
		[2, undefined],
		[5, T + 3600 + DAY],
	])("that resolves after %i days, muted and unmuted, is reminded at %s", (days, due) => {
		const a = quiet(days);
		mute(a, null, "sam@x.test", T);
		unmute(a, T + 3600);
		expect(reminderDueAt(a)).toBe(due);
	});
});

describe("an alert's sample", () => {
	const DAY = 24 * 60 * MIN;
	const sampled = (state: IncidentState, extra: Partial<Alert> = {}) =>
		alert(state, { sampleKey: "k", sampleSavedAt: T, ...extra });

	it.each(STATES)("of a %s alert is written again after 7 days only if active", (state) => {
		const active = state === "open" || state === "acked" || state === "regressed";
		const a = sampled(state);
		expect(sampleToRenew(a, T + 7 * DAY - 1)).toBeUndefined();
		expect(sampleToRenew(a, T + 7 * DAY)).toBe(active ? "k" : undefined);
	});

	it.each(["open", "acked", "regressed"] as const)(
		"of an active %s alert is due at once when never written",
		(state) => {
			expect(sampleToRenew(alert(state, { sampleKey: "k" }), T)).toBe("k");
		}
	);

	it("is due once when the alert resolves", () => {
		const a = sampled("open", { sampleRetryAt: T + DAY });
		resolve(a, T + 1);
		expect(sampleToRenew(a, T + 1)).toBe("k");
		sampleSaved(a, T + 1);
		expect(sampleToRenew(a, T + 30 * DAY)).toBeUndefined();
	});

	it("waits a day after failing", () => {
		const a = sampled("open");
		sampleNotSaved(a, T + 7 * DAY);
		expect(sampleToRenew(a, T + 8 * DAY - 1)).toBeUndefined();
		expect(sampleToRenew(a, T + 8 * DAY)).toBe("k");
	});

	it("is forgotten when the alert opens", () => {
		const a = sampled("resolved", { sampleRetryAt: T });
		open(a, { since: T, count: 5 }, T + 1);
		expect(a).not.toHaveProperty("sampleKey");
		expect(a).not.toHaveProperty("sampleSavedAt");
		expect(a).not.toHaveProperty("sampleRetryAt");
	});
});

describe("deleting an old alert", () => {
	const DAY = 24 * 60 * MIN;

	it.each(STATES)("is for one that is over, not a %s one", (state) => {
		const over = state === "resolved" || state === "expired";
		expect(isOldAndOver(alert(state), T + 1)).toBe(over);
		expect(isOldAndOver(alert(state), T)).toBe(false);
	});

	it("counts from the resolve when D1 has its time", () => {
		const a = alert("resolved", { resolvedAt: T + DAY, resolvedBy: undefined });
		expect(isOldAndOver(a, T + DAY)).toBe(false);
		expect(isOldAndOver(a, T + DAY + 1)).toBe(true);
	});

	it("goes by last seen for an alert resolved before the upgrade", () => {
		expect(isOldAndOver(alert("resolved", { resolvedAt: T + DAY }), T + 1)).toBe(true);
	});
});

describe("undoResolve", () => {
	const HOUR = 60 * MIN;
	const resolved = (state: IncidentState, extra: Partial<Alert> = {}) => {
		const a = alert(state, { since: T - 60, openedAt: T - 60, ...extra });
		resolve(a, T + 1, "sam");
		return a;
	};

	it.each(["open", "regressed", "acked"] as const)("puts an %s alert back as it was", (state) => {
		const before = alert(state, { since: T - 60, ackedBy: "kim", reminders: 2 });
		const a = resolved(state, { ackedBy: "kim", reminders: 2 });
		a.dirty = false;
		expect(undoResolve(a, T + 2)).toBe(true);
		expect(a).toEqual({ ...before, openedAt: T + 2, dirty: true });
		expect(a.resolvedAt).toBeUndefined();
		expect("resolvedBy" in a).toBe(false);
	});

	it("counts the errors that arrived while it was resolved", () => {
		const a = resolved("open");
		receive(a, errors(T + 2, 4), T + 2);
		undoResolve(a, T + 3);
		expect(a).toMatchObject({ count: 14, total: 14, notifiedCount: 7 });
	});

	it("starts the quiet time again, however long the alert has been quiet", () => {
		const a = resolved("open");
		undoResolve(a, T + 10 * HOUR);
		expect(resolveDueAt(a)).toBe(T + 11 * HOUR);
		expect(tick(a, T + 10 * HOUR)).toBeUndefined();
		expect(a.state).toBe("open");
	});

	it("keeps the time of a reminder that isn't due yet", () => {
		const a = resolved("open");
		const due = reminderDueAt(alert("open"));
		undoResolve(a, T + 2);
		expect(reminderDueAt(a)).toBe(due);
	});

	it("puts off a reminder that fell due while the alert was resolved", () => {
		const a = resolved("open");
		undoResolve(a, T + 100 * HOUR);
		expect(a.notifiedAt).toBe(T + 100 * HOUR);
		expect(reminderDueAt(a)).toBeGreaterThan(T + 100 * HOUR);
	});

	it("does nothing the second time", () => {
		const a = resolved("acked");
		undoResolve(a, T + 2);
		const once = structuredClone(a);
		expect(undoResolve(a, T + 3)).toBe(false);
		expect(a).toEqual(once);
	});

	it("does nothing once the error has come back", () => {
		const a = resolved("open");
		open(a, { since: T + 5, count: 5 }, T + 5);
		const back = structuredClone(a);
		expect(undoResolve(a, T + 6)).toBe(false);
		expect(a).toEqual(back);
	});

	it("has nothing to undo after the alert resolves itself, even one undone before", () => {
		const a = resolved("open");
		undoResolve(a, T + 2);
		expect(tick(a, T + 2 + HOUR)).toMatchObject({ transition: "resolved" });
		expect(undoResolve(a, T + 3 + HOUR)).toBe(false);
	});

	it("has nothing to undo after it came back and then resolved itself", () => {
		const a = resolved("open");
		open(a, { since: T + 5, count: 5 }, T + 5);
		tick(a, T + 10 * HOUR);
		expect(a.state).toBe("resolved");
		expect(undoResolve(a, T + 11 * HOUR)).toBe(false);
	});
});

describe("a muted alert", () => {
	const HOUR = 60 * MIN;
	const DAY = 24 * HOUR;
	const muted = (state: IncidentState, seconds: number | null = HOUR) => {
		const a = alert(state);
		mute(a, seconds, "sam@x.test", T);
		return a;
	};

	it.each([
		["observing", false],
		["expired", false],
		["open", true],
		["regressed", true],
		["acked", true],
		["resolved", true],
	] as const)("can be %s: %s", (state, can) => {
		const a = alert(state);
		expect(mute(a, HOUR, "sam@x.test", T)).toBe(can);
		expect(a.mutedUntil).toBe(can ? T + HOUR : undefined);
		expect(a.dirty).toBe(can);
	});

	it("is left as it was by a second press, and unmuting one that isn't muted does nothing", () => {
		const a = muted("open");
		expect(mute(a, 7 * DAY, "kim@x.test", T + 1)).toBe(false);
		expect(a).toMatchObject({ mutedUntil: T + HOUR, mutedBy: "sam@x.test" });
		expect(unmute(a, T + 2)).toBe(true);
		expect(a).not.toHaveProperty("mutedUntil");
		expect(a).not.toHaveProperty("mutedBy");
		expect(unmute(a, T + 3)).toBe(false);
	});

	it("can be muted until someone unmutes it, with no alarm for the end of it", () => {
		const a = muted("resolved", null);
		expect(a.mutedUntil).toBe(UNTIL_UNMUTED);
		expect(nextDueAt(a)).toBeUndefined();
		expect(nextDueAt(muted("resolved"))).toBe(T + HOUR);
	});

	it("counts, opens and resolves itself without an email", () => {
		const a = muted("observing", null);
		Object.assign(a, { state: "open", mutedUntil: UNTIL_UNMUTED });
		expect(receive(a, errors(T + DAY), T + DAY).email).toBeUndefined();
		expect(a.total).toBe(11);
		expect(a.count).toBe(11);
		expect(reminderDueAt(a)).toBeUndefined();
		expect(tick(a, T + 2 * DAY)).toBeUndefined();
		expect(a.state).toBe("resolved");
		expect(open(a, { since: T + 3 * DAY, count: 5 }, T + 3 * DAY)).toBeUndefined();
		expect(a.state).toBe("regressed");
		expect(a.mutedUntil).toBe(UNTIL_UNMUTED);
	});

	it.each(["open", "regressed", "acked"] as const)(
		"emails the next new error at once when its mute is over, while %s",
		(state) => {
			const a = muted(state);
			receive(a, errors(T + 1), T + 1);
			const { email } = receive(a, errors(T + HOUR), T + HOUR);
			expect(email?.transition).toBe("still_firing");
			expect(a).not.toHaveProperty("tellNext");
			expect(receive(a, errors(T + HOUR + 1), T + HOUR + 1).email).toBeUndefined();
		}
	);

	it("does the same when unmuted by hand", () => {
		const a = muted("open");
		unmute(a, T + MIN);
		expect(a.notifiedCount).toBe(a.count);
		expect(receive(a, errors(T + 2 * MIN), T + 2 * MIN).email?.transition).toBe("still_firing");
	});

	it.each(["receive", "tick"] as const)("is ended by %s when the timer is late", (how) => {
		const a = muted("open");
		a.rule = { ...RULE, autoResolve: false };
		const at = T + 2 * HOUR;
		if (how === "receive") expect(receive(a, errors(at), at).email).toBeDefined();
		else expect(tick(a, T + HOUR + 1)).toBeUndefined();
		expect(a).not.toHaveProperty("mutedUntil");
	});

	it("reminds about a quiet alert a day after the mute ended, not after the alarm ran", () => {
		const a = muted("open");
		a.rule = { ...RULE, autoResolve: false };
		tick(a, T + HOUR + 5 * MIN);
		expect(reminderDueAt(a)).toBe(T + HOUR + DAY);
		expect(tick(a, T + HOUR + DAY)?.transition).toBe("still_open");
	});

	it.each([
		["acknowledged", (a: Alert) => acknowledge(a, "kim@x.test", T + 2 * HOUR)],
		["resolved", (a: Alert) => resolve(a, T + 2 * HOUR)],
	])("is ended first when %s after it ran out", (_, press) => {
		const a = muted("open");
		press(a);
		expect(a).not.toHaveProperty("mutedUntil");
		expect(a).not.toHaveProperty("tellNext");
	});

	it("is not emailed about by undoing a resolve", () => {
		const a = muted("open");
		resolve(a, T + 1);
		receive(a, errors(T + 2), T + 2);
		unmute(a, T + 3);
		undoResolve(a, T + 4);
		expect(a).not.toHaveProperty("tellNext");
	});

	it("is never old and over, however long ago it was last seen", () => {
		const a = muted("resolved", null);
		a.resolvedBy = undefined;
		expect(isOldAndOver(a, T + 1000 * DAY)).toBe(false);
		unmute(a, T + DAY);
		expect(isOldAndOver(a, T + 1000 * DAY)).toBe(true);
	});
});

describe("what a webhook is told", () => {
	const told = (before: IncidentState, after: IncidentState, email?: Transition, muted = false) =>
		webhookEvent(before, alert(after, muted ? { mutedUntil: T + 60 } : {}), email);
	const CASES: [IncidentState, IncidentState, Transition | undefined, string | undefined][] = [
		["observing", "observing", undefined, undefined],
		["observing", "open", "open", "alert.opened"],
		["expired", "open", "open", "alert.opened"],
		["resolved", "regressed", "regressed", "alert.reopened"],
		["resolved", "open", undefined, "alert.reopened"],
		["open", "open", "still_firing", "alert.still_failing"],
		["acked", "acked", "still_open", "alert.still_open"],
		["open", "open", undefined, undefined],
		["open", "acked", undefined, "alert.acknowledged"],
		["open", "resolved", "resolved", "alert.resolved"],
		["acked", "resolved", undefined, "alert.resolved"],
		["resolved", "resolved", undefined, undefined],
	];

	it.each(CASES)("for %s to %s with a %s email", (before, after, email, event) => {
		expect(told(before, after, email)).toBe(event);
	});

	it("of a muted alert is only that it was acknowledged or resolved", () => {
		const events = CASES.flatMap(([before, after, email]) => {
			const event = told(before, after, email, true);
			return event ? [event] : [];
		});
		expect(events).toEqual(["alert.acknowledged", "alert.resolved", "alert.resolved"]);
	});
});
