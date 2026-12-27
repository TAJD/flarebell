import { describe, expect, it } from "vitest";
import type { KnownVersion } from "../src/incident-types";
import { isOlderVersion, newAlert, newVersionMark, receive } from "../src/lifecycle";
import { newInText } from "../src/notifier/render";
import { webhookBody } from "../src/webhook-format";

const T = 2_000_000_000;
const HOUR = 3600;
const old: KnownVersion = { id: "v1", heardAt: T - 100 * HOUR };
const fresh: KnownVersion = { id: "v2", tag: "v1.2.3", heardAt: T - 240 };
const from = (id: string | undefined, timestamp = T) => ({
	timestamp,
	version: id === undefined ? undefined : { id },
});

describe("an error is new in a version", () => {
	it("when the newest version, first heard from that day, is all it comes from", () => {
		expect(newVersionMark([from("v2"), from("v2", T - 10)], [old, fresh], T)).toEqual({
			...fresh,
			errorAt: T - 10,
		});
	});

	it.each([
		["one of the first errors carries another version", [from("v2"), from("v1")]],
		["one of them carries none", [from("v2"), from(undefined)]],
		["they carry none", [from(undefined)]],
		["the version isn't recorded", [from("v3")]],
	])("not when %s", (_, events) => {
		expect(newVersionMark(events, [old, fresh], T)).toBeUndefined();
	});

	it("not on the first version ever heard from", () => {
		expect(newVersionMark([from("v2")], [fresh], T)).toBeUndefined();
	});

	it("not when a newer version is known", () => {
		const newer = { id: "v3", heardAt: T - 10 };
		expect(newVersionMark([from("v2")], [old, fresh, newer], T)).toBeUndefined();
	});

	it("not a day or more after the version was first heard from", () => {
		const at = (ago: number) =>
			newVersionMark([from("v2")], [old, { ...fresh, heardAt: T - ago }], T);
		expect(at(24 * HOUR)).toBeUndefined();
		expect(at(24 * HOUR - 1)).toBeDefined();
	});
});

describe("which version is older", () => {
	const made = (createdAt: number | undefined, heardAt?: number) => ({
		id: "v",
		createdAt,
		heardAt,
	});

	it("goes by when each was made, if both say", () => {
		expect(isOlderVersion(made(1, 20), made(2, 10))).toBe(true);
		expect(isOlderVersion(made(2, 10), made(1, 20))).toBe(false);
	});

	it("goes by when each was first heard from otherwise", () => {
		expect(isOlderVersion(made(undefined, 10), made(1, 20))).toBe(true);
		expect(isOlderVersion(made(3, 20), made(undefined, 10))).toBe(false);
	});

	it("can't tell of a version that says neither", () => {
		expect(isOlderVersion(made(undefined), made(undefined, 10))).toBe(false);
		expect(isOlderVersion(made(undefined, 10), made(undefined))).toBe(false);
	});
});

describe("the mark on an alert", () => {
	const rule = {
		count: 5,
		windowMin: 5,
		cooldownMin: 30,
		resolveAfterMin: 30,
		hourlyCap: 20,
		enabled: true,
	};
	const newInVersion = { ...fresh, errorAt: T };
	const marked = () => {
		const alert = newAlert(rule, T);
		receive(alert, { rule, events: [{ count: 1, timestamp: T }], newInVersion }, T);
		alert.dirty = false;
		return alert;
	};
	const later = (alert: ReturnType<typeof marked>, versions: KnownVersion[] | undefined) =>
		receive(alert, { rule, events: [{ count: 1, timestamp: T }], versions, newInVersion }, T);

	it("is set only when the alert first hears of the error", () => {
		const alert = newAlert(rule, T);
		receive(alert, { rule, events: [{ count: 1, timestamp: T }] }, T);
		later(alert, [fresh]);
		expect(alert.newInVersion).toBeUndefined();
	});

	it("goes when an older version fails the same way", () => {
		const alert = marked();
		later(alert, [old]);
		expect(alert.newInVersion).toBeUndefined();
		expect(alert.dirty).toBe(true);
	});

	it.each([
		["its own version", [fresh]],
		["a newer one", [{ id: "v3", heardAt: T }]],
		["none", []],
		["none it was told of", undefined],
	])("stays for errors from %s", (_, versions) => {
		const alert = marked();
		later(alert, versions);
		expect(alert.newInVersion).toEqual(newInVersion);
		expect(alert.dirty).toBe(false);
	});
});

describe("what it says", () => {
	it.each([
		[240, "Flarebell first heard from this version 4 minutes before this error."],
		[59, "Flarebell first heard from this version less than a minute before this error."],
		[3 * HOUR + 60, "Flarebell first heard from this version 3 hours 1 minute before this error."],
		[0, "This was the first error from that version."],
		[-5, "This was the first error from that version."],
	])("%d seconds after the version", (gap, heard) => {
		expect(newInText({ ...fresh, errorAt: fresh.heardAt + gap })).toBe(`New in v1.2.3. ${heard}`);
	});

	it("names a version without a tag by its id, on one line", () => {
		expect(newInText({ id: "ab\n cd", heardAt: T, errorAt: T })).toContain("New in ab cd.");
	});

	it("is in the webhook as the tag or id, or null, as the first seen version is", () => {
		const alert = {
			id: "a",
			title: "t",
			state: "open" as const,
			kind: "request" as const,
			app: { id: "s", name: "s" },
			environment: "production",
			fingerprint: "f",
			count: 1,
			firstSeenAt: T,
			lastSeenAt: T,
		};
		const sent = (
			newInVersion?: { id: string; tag?: string },
			firstSeenVersion?: { id: string; tag?: string }
		) =>
			JSON.parse(
				webhookBody(
					"alert.opened",
					T,
					{ ...alert, newInVersion, firstSeenVersion },
					{
						publicUrl: "https://x.test",
						withMessage: false,
					}
				)
			).data;
		expect(sent()).toMatchObject({ version: 1, alert: { new_in_version: null } });
		expect(sent({ id: "v2" }).alert.new_in_version).toBe("v2");
		expect(sent({ id: "v2", tag: "v1.2.3" }).alert.new_in_version).toBe("v1.2.3");
		const untagged = { id: "v2", tag: "" };
		expect(sent(untagged, untagged).alert).toMatchObject({
			new_in_version: "v2",
			first_seen_version: "v2",
		});
	});
});
