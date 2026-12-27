import { describe, expect, it } from "vitest";
import { groupName, ruleSentence, wholeUnit } from "../src/admin/rule-words";

const rule = {
	enabled: true,
	count: 5,
	windowMin: 5,
	autoResolve: true,
	resolveAfterMin: 30,
};

describe("a rule as a sentence", () => {
	it.each([
		[
			"repeated errors, ending by itself",
			{},
			"Alerts after 5 of the same error in 5 minutes. Ends after 30 minutes without an error.",
		],
		[
			"the first error, ending by hand",
			{ count: 1, autoResolve: false },
			"Alerts on the first error. Ends only when someone resolves it.",
		],
		[
			"one of each unit",
			{ count: 2, windowMin: 1, resolveAfterMin: 60 },
			"Alerts after 2 of the same error in 1 minute. Ends after 1 hour without an error.",
		],
		[
			"large numbers",
			{ count: 1000, windowMin: 1440, resolveAfterMin: 10_080 },
			"Alerts after 1,000 of the same error in 1 day. Ends after 7 days without an error.",
		],
		[
			"never",
			{ enabled: false },
			"Never alerts. These errors don't show on the Alerts page either.",
		],
	])("says %s", (_, changes, sentence) => {
		expect(ruleSentence({ ...rule, ...changes })).toBe(sentence);
	});

	it("uses the largest unit that keeps the number whole", () => {
		expect([1, 60, 90, 1440, 1560].map(wholeUnit)).toEqual([
			[1, "minutes"],
			[1, "hours"],
			[90, "minutes"],
			[1, "days"],
			[26, "hours"],
		]);
	});

	it("names a group by its kind, its name or both", () => {
		expect(groupName("job", null)).toBe("Jobs");
		expect(groupName(null, "/api/*")).toBe("Errors named /api/*");
		expect(groupName("job", "Shop.Workers.*")).toBe("Jobs named Shop.Workers.*");
	});
});
