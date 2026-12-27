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

	describe("a long Python traceback", () => {
		const parseStack = (stack: string) =>
			ErrorEventSchema.parse({ ...minimal, error: { name: "E", message: "m", stack } }).error
				?.stack ?? "";
		const frame = (i: number) => `  File "/app/é${i}.py", line ${i}, in f${i}\n    call(${i})\n`;
		const frames = (n: number) => Array.from({ length: n }, (_, i) => frame(i)).join("");
		const HEAD = "Traceback (most recent call last):\n";

		it("keeps the frames nearest the failure, on whole lines", () => {
			const kept = parseStack(`${HEAD}${frames(200)}ValueError: boom`);
			expect(bytes(kept)).toBeLessThanOrEqual(STACK_MAX_BYTES);
			expect(bytes(kept)).toBeGreaterThan(STACK_MAX_BYTES - 100);
			expect(kept).toMatch(/^( {2}File "| {4}call\()/);
			expect(`${kept}\n`.endsWith(frames(200).slice(-200))).toBe(true);
			expect(kept).not.toContain("\uFFFD");
		});

		it("doesn't let a long message push the frames out", () => {
			const long = `ValueError: ${"x\n".repeat(STACK_MAX_BYTES)}`;
			expect(parseStack(`${HEAD}${frames(200)}${long}`)).toContain("in f199\n    call(199)");
			expect(parseStack(`${HEAD}${frames(3)}${long}`)).toContain("in f2\n    call(2)");
		});

		it("removes values from the frames it keeps, however long it is", () => {
			const lines = '  File "a.py", line 1, in f\n    pay("4111 1111 1111 1111")\n';
			for (const times of [80, 400]) {
				const kept = parseStack(`${HEAD}${lines.repeat(times)}ValueError: boom`);
				expect(kept).toMatch(/pay\("\[card\]"\)\n?$/);
				expect(kept).not.toContain("1111");
				expect(bytes(kept)).toBeLessThanOrEqual(STACK_MAX_BYTES);
			}
		});

		it("leaves one that fits alone", () => {
			const stack = `${HEAD}${frames(5)}ValueError: boom`;
			expect(parseStack(stack)).toBe(stack);
		});

		it("stays within the limit when one line is longer than it", () => {
			const kept = parseStack(`${HEAD}${frames(1)}    ${"é".repeat(STACK_MAX_BYTES)}`);
			expect(kept.startsWith(HEAD)).toBe(true);
			expect(bytes(kept)).toBeLessThanOrEqual(STACK_MAX_BYTES);
			expect(kept).not.toContain("\uFFFD");
		});

		it.each(["\n", " ", '  File "a\n', '  File "a", line 1\n'])(
			"copes with 256 KB of %j",
			(piece) => {
				const kept = parseStack(piece.repeat(262_144 / piece.length));
				expect(bytes(kept)).toBeLessThanOrEqual(STACK_MAX_BYTES);
			}
		);

		it("still keeps the start of a JavaScript stack that quotes one", () => {
			const stack = `Error: ${frame(1)}${"    at f (a.js:1:1)\n".repeat(400)}`;
			expect(parseStack(stack)).toBe(stack.slice(0, parseStack(stack).length));
		});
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

describe("the kind of error", () => {
	const error = { name: "KeyError", message: "no id" };
	const issues = (input: object) => {
		const parsed = ErrorEventSchema.safeParse({ service: "api", ...input });
		return parsed.error?.issues.map(({ path, code }) => `${path.join(".")}: ${code}`) ?? [];
	};

	it("is a web request unless the event says otherwise", () => {
		expect(ErrorEventSchema.parse(minimal).errorKind).toBe("request");
	});

	it.each(["page", "job", "process", "log", "browser"])(
		"%s needs an error, and no method or status",
		(errorKind) => {
			expect(issues({ errorKind, error })).toEqual([]);
			expect(issues({ errorKind, method: "GET", status: 500 })).toEqual(["error: invalid_type"]);
		}
	);

	it("still asks a request for its method and status", () => {
		expect(issues({ error })).toEqual(["method: invalid_type", "status: invalid_type"]);
		expect(issues({ errorKind: "request", method: "GET", error })).toEqual([
			"status: invalid_type",
		]);
	});

	it("refuses one it doesn't know", () => {
		expect(issues({ errorKind: "cron", error })).toEqual(["errorKind: invalid_value"]);
	});
});
