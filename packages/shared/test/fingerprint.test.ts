import { describe, expect, it } from "vitest";
import { fingerprint, topFrame } from "../src";

const stack = (line: number) =>
	`TypeError: boom\n    at getIssue (src/issues.ts:${line}:7)\n    at dispatch (hono.js:1:1)`;

const thrown = {
	service: "api",
	method: "GET",
	status: 500,
	route: "/issues/:id",
	error: { name: "TypeError", message: "issue 42 not found", stack: stack(10) },
};
const returned = { service: "api", method: "GET", status: 503, route: "/issues/:id" };

describe("topFrame", () => {
	it("takes the first frame without its line and column", () => {
		expect(topFrame(stack(10))).toBe("getIssue (src/issues.ts)");
	});

	it("handles a frame with no function name", () => {
		expect(topFrame("Error: x\n    at file:///src/index.js:10:5")).toBe("file:///src/index.js");
	});

	it.each([undefined, "", "Error: no frames"])("is empty for %j", (value) => {
		expect(topFrame(value)).toBe("");
	});
});

describe("fingerprint of an exception", () => {
	it("is a sha1 in hex", async () => {
		expect(await fingerprint(thrown)).toMatch(/^[0-9a-f]{40}$/);
	});

	it("ignores ids in the message and line numbers in the stack", async () => {
		const other = {
			...thrown,
			error: { name: "TypeError", message: "issue 7 not found", stack: stack(99) },
		};
		expect(await fingerprint(other)).toBe(await fingerprint(thrown));
	});

	it("ignores the method and status", async () => {
		expect(await fingerprint({ ...thrown, method: "POST", status: 502 })).toBe(
			await fingerprint(thrown)
		);
	});

	it.each([
		["service", { service: "web" }],
		["route", { route: "/projects/:id" }],
		["name", { error: { ...thrown.error, name: "RangeError" } }],
		["message", { error: { ...thrown.error, message: "something else" } }],
		["top frame", { error: { ...thrown.error, stack: "E\n    at other (src/x.ts:1:1)" } }],
	])("changes with the %s", async (_, change) => {
		expect(await fingerprint({ ...thrown, ...change })).not.toBe(await fingerprint(thrown));
	});

	it("works with an empty stack", async () => {
		const error = { name: "Error", message: "x", stack: "" };
		expect(await fingerprint({ ...thrown, error })).toMatch(/^[0-9a-f]{40}$/);
	});
});

describe("fingerprint values are stable", () => {
	it("pins the digest of an exception", async () => {
		expect(await fingerprint(thrown)).toBe("ee63ea04c5fc37f29c61d878216e6f818c71baf7");
	});

	it("pins the digest of a 5xx with no exception", async () => {
		expect(await fingerprint(returned)).toBe("92ae4fc87d15bc219e46af6df3e5d2a9180c5597");
	});
});

describe("fingerprint supplied by the sender", () => {
	const job = { service: "api", method: "JOB", status: 500, route: "MyApp.Worker" };

	it("joins events with different messages and routes", async () => {
		const a = await fingerprint({ ...job, fingerprint: "abc", error: thrown.error });
		const b = await fingerprint({
			...thrown,
			fingerprint: "abc",
			error: { ...thrown.error, message: "other" },
		});
		expect(a).toBe(b);
	});

	it("separates different fingerprints with identical messages", async () => {
		const a = await fingerprint({ ...thrown, fingerprint: "abc" });
		const b = await fingerprint({ ...thrown, fingerprint: "abd" });
		expect(a).not.toBe(b);
	});

	it("keeps services apart", async () => {
		expect(await fingerprint({ ...job, fingerprint: "abc" })).not.toBe(
			await fingerprint({ ...job, service: "web", fingerprint: "abc" })
		);
	});

	it("cannot collide with a value derived from the event", async () => {
		const derived = await fingerprint(returned);
		const parts = ["api", "GET", "/issues/:id", 503].map(String).join("");
		expect(await fingerprint({ ...returned, fingerprint: parts })).not.toBe(derived);
		expect(await fingerprint({ ...job, service: "x", fingerprint: "y" })).not.toBe(
			await fingerprint({ service: "x", method: "y", status: 500, route: "MyApp.Worker" })
		);
	});

	it("does not put the sender's value in the digest as plain text", async () => {
		expect(await fingerprint({ ...job, fingerprint: "secret-value" })).toMatch(/^[0-9a-f]{40}$/);
	});
});

describe("fingerprint of a 5xx with no exception", () => {
	it.each([
		["service", { service: "web" }],
		["method", { method: "POST" }],
		["route", { route: "/projects/:id" }],
		["status", { status: 500 }],
	])("changes with the %s", async (_, change) => {
		expect(await fingerprint({ ...returned, ...change })).not.toBe(await fingerprint(returned));
	});

	it("groups different ids when no route was sent", async () => {
		const at = (path: string) => fingerprint({ ...returned, route: undefined, path });
		expect(await at("/issues/1")).toBe(await at("/issues/2"));
	});
});

// The raw text is what alerts were fingerprinted on before these values were removed.
describe("fingerprint after removing personal data", () => {
	it.each([
		["declined 4111111111111111", "declined [card]"],
		["refused 10.0.0.1:5432", "refused [ip]:5432"],
		["from 192.168.1.255.", "from [ip]."],
	])("groups %j as %j", async (before, after) => {
		const of = (message: string) =>
			fingerprint({ ...thrown, error: { name: "Error", message, stack: stack(1) } });
		expect(await of(after)).toBe(await of(before));
	});

	it.each([
		["/cards/4111111111111111", "/cards/[card]"],
		["/reset/ghp_Abc123Def456", "/reset/[token]"],
	])("groups the path %s as %s", async (before, after) => {
		const of = (path: string) => fingerprint({ ...thrown, route: undefined, path });
		expect(await of(after)).toBe(await of(before));
	});
});
