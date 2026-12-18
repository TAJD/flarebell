import { describe, expect, it } from "vitest";
import { collapsePath, normalize, routeTemplate } from "../src";

describe("normalize", () => {
	it.each([
		["issue 42 not found", "issue <n> not found"],
		["took 12.5ms", "took <n>ms"],
		["no row 3F2504E0-4F89-41D3-9A0C-0305E82C3301", "no row <uuid>"],
		["no token pk_9f8e7d6c5b", "no token <id>"],
		[
			"Cannot read properties of undefined (reading 'slug')",
			"Cannot read properties of undefined (reading <str>)",
		],
		['missing "a b" and `c`', "missing <str> and <str>"],
		["can't find the user's plan", "can't find the user's plan"],
		["", ""],
	])("%j becomes %j", (message, expected) => {
		expect(normalize(message)).toBe(expected);
	});
});

describe("collapsePath", () => {
	it.each([
		["/api/issues/42", "/api/issues/:id"],
		["/api/issues/PROJ-42/comments", "/api/issues/:id/comments"],
		["/u/3f2504e0-4f89-41d3-9a0c-0305e82c3301", "/u/:id"],
		["/files/V1StGXR8_Z5jdHi6B", "/files/:id"],
		["/api/v1/projects?token=abc", "/api/v1/projects"],
		["/", "/"],
	])("%s becomes %s", (path, expected) => {
		expect(collapsePath(path)).toBe(expected);
	});
});

describe("routeTemplate", () => {
	it("uses the matched route when there is one", () => {
		expect(routeTemplate({ route: "/issues/:id", path: "/issues/42" })).toBe("/issues/:id");
	});

	it.each(["*", "/*", undefined])("falls back to the path when the route is %s", (route) => {
		expect(routeTemplate({ route, path: "/issues/42" })).toBe("/issues/:id");
	});

	it("is empty when neither was sent", () => {
		expect(routeTemplate({})).toBe("");
	});
});
