import { describe, expect, it } from "vitest";
import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "../src";

// Written out by hand. If one of these changes, open alerts split in two on upgrade.
const chrome = [
	"TypeError: Cannot read properties of undefined (reading 'slug')",
	"    at Object.projectRoute (https://shop.example/assets/js/app-c6ceabce.js:1:2345)",
].join("\n");
const firefox = "projectRoute@https://shop.example/assets/js/app-c6ceabce.js:1:2345";
const error = {
	name: "TypeError",
	message: "Cannot read properties of undefined (reading 'slug')",
	stack: chrome,
};
const base = { service: "api", route: "/projects/:id", error };

const PINNED: [string, ErrorEventInput, string][] = [
	["request", { ...base, method: "GET", status: 500 }, "75a61e7984d94be3be35dab83b56c48b90a71552"],
	[
		"request with no error",
		{ service: "api", method: "GET", status: 503, path: "/o/42" },
		"89bd181fbc8bc9f788a0fe8009db9a0db205e436",
	],
	["page", { ...base, errorKind: "page" }, "75a61e7984d94be3be35dab83b56c48b90a71552"],
	["job", { ...base, errorKind: "job" }, "75a61e7984d94be3be35dab83b56c48b90a71552"],
	["process", { ...base, errorKind: "process" }, "75a61e7984d94be3be35dab83b56c48b90a71552"],
	["log", { ...base, errorKind: "log" }, "75a61e7984d94be3be35dab83b56c48b90a71552"],
	[
		"a Firefox stack",
		{ ...base, errorKind: "job", error: { ...error, stack: firefox } },
		"46929a660aecf35e567541c4b1befa0dbbb0b368",
	],
	[
		"a browser app's own",
		{ ...base, errorKind: "browser", fingerprint: "checkout" },
		"9ca538f7d99f317333c81c544cae62a621048f1f",
	],
];

describe("fingerprints that must not change", () => {
	it.each(PINNED)("%s", async (_, input, digest) => {
		expect(await fingerprint(ErrorEventSchema.parse(input))).toBe(digest);
	});
});
