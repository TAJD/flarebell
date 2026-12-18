import { describe, expect, it } from "vitest";
import { ErrorEventSchema, STACK_MAX_BYTES, toErrorInfo } from "../src";

const minimal = { service: "api", method: "GET", status: 500 };
const bytes = (s: string) => new TextEncoder().encode(s).length;

describe("ErrorEventSchema", () => {
	it("fills in the environment, count and timestamp", () => {
		const before = Math.floor(Date.now() / 1000);
		const event = ErrorEventSchema.parse(minimal);
		expect(event).toMatchObject({ environment: "production", count: 1 });
		expect(event.timestamp).toBeGreaterThanOrEqual(before);
	});

	it("accepts a sender fingerprint of 1 to 200 characters and rejects the rest", () => {
		const parse = (fingerprint: string) => ErrorEventSchema.safeParse({ ...minimal, fingerprint });
		expect(parse("a").success).toBe(true);
		expect(parse("a".repeat(200)).success).toBe(true);
		expect(parse("").success).toBe(false);
		expect(parse("a".repeat(201)).success).toBe(false);
	});

	it("drops unknown fields at every level", () => {
		const event = ErrorEventSchema.parse({
			...minimal,
			body: "secret",
			error: { name: "Error", message: "x", cause: "secret" },
		});
		expect(event).not.toHaveProperty("body");
		expect(event.error).toEqual({ name: "Error", message: "x" });
	});

	it("caps the stack at 4 KB", () => {
		const stack = "a".repeat(STACK_MAX_BYTES * 2);
		const event = ErrorEventSchema.parse({
			...minimal,
			error: { name: "E", message: "m", stack },
		});
		expect(event.error?.stack).toHaveLength(STACK_MAX_BYTES);
	});

	it("caps by bytes without splitting a character", () => {
		const stack = `a${"é".repeat(STACK_MAX_BYTES)}`;
		const event = ErrorEventSchema.parse({
			...minimal,
			error: { name: "E", message: "m", stack },
		});
		expect(bytes(event.error?.stack ?? "")).toBe(STACK_MAX_BYTES - 1);
		expect(event.error?.stack).not.toContain("\uFFFD");
	});

	it.each([
		["no service", { ...minimal, service: "" }],
		["a status that isn't HTTP", { ...minimal, status: 42 }],
		["a zero count", { ...minimal, count: 0 }],
		["a missing method", { service: "api", status: 500 }],
	])("rejects %s", (_, input) => {
		expect(ErrorEventSchema.safeParse(input).success).toBe(false);
	});
});

describe("toErrorInfo", () => {
	it("keeps an Error's name, message and stack", () => {
		const err = new TypeError("boom");
		expect(toErrorInfo(err)).toEqual({ name: "TypeError", message: "boom", stack: err.stack });
	});

	it.each([
		["a string", "boom", "boom"],
		["an object", { code: 1 }, '{"code":1}'],
		["undefined", undefined, "undefined"],
		["null", null, "null"],
		["a bigint", 1n, "1"],
	])("describes %s that was thrown", (_, thrown, message) => {
		expect(toErrorInfo(thrown)).toEqual({ name: "NonErrorThrown", message });
	});
});
