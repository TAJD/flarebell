import { describe, expect, it } from "vitest";
import { ErrorEventSchema, fingerprint, reduceEvent, scrub } from "../src";

const event = (error: { message?: string; stack?: string } = {}) =>
	ErrorEventSchema.parse({
		service: "svc",
		method: "GET",
		status: 500,
		route: "/users/:id",
		path: "/users/12345/orders/ord-77",
		headers: { "user-agent": "Ada's phone" },
		error: { name: "KeyError", message: "no order 991 for 'Ada Lovelace'", ...error },
	});

const stackOf = (stack: string, level: "masked" | "location") =>
	reduceEvent(event({ stack }), level).error?.stack;

const FRAMES = {
	javascript: [
		"    at total (file:///app/src/orders.ts:42:18)",
		"    at async Promise.all (index 0)",
		"    at new Cart (src/cart.ts:3:9)",
		"    at Object.run [as handler] (node:internal/timers:514:21)",
		"    at Array.map (<anonymous>)",
		"    at JSON.parse (native)",
		"    at /srv/app/index.js:10:5",
		"    at async file:///app/worker.mjs:7:3",
		"    at C:\\Program Files\\app\\x.js:1:2",
		"    at render (C:\\Program Files (x86)\\app\\x.js:1:2)",
		"    at Page (webpack-internal:///(app-pages-browser)/./app/(shop)/page.js:5:11)",
		// A removed query takes the line and column with it.
		"    at boot (https://cdn.example.com/app.js)",
		"    at https://cdn.example.com/app.js",
		"    at com.example.Orders.total(Orders.java:42)",
		"    at java.base/java.lang.Thread.run(Native Method)",
	],
	browser: [
		"total@https://example.com/assets/app.js:1:2",
		"a.prototype.total@https://example.com/assets/app.js:1:2",
		"showTotal/a/<@https://example.com/assets/app.js:1:2",
		"@https://example.com/assets/app.js:1:2",
		"render/<@https://example.com/assets/app.js:12:3",
		"async*load@https://example.com/assets/app.js:12:3",
		"promise callback*boot@https://example.com/assets/app.js:12:3",
		"global code@https://example.com/assets/app.js:1:2",
		"forEach@[native code]",
		"@https://example.com/assets/app.js",
		"run@webkit-masked-url://hidden/:1:2",
	],
	python: [
		'  File "/app/shop/orders.py", line 42, in total',
		'  File "<frozen importlib._bootstrap>", line 1387, in _gcd_import',
		'  File "/app/main.py", line 3, in <module>',
	],
	elixir: [
		"    (my_app 0.1.0) lib/my_app/orders.ex:42: MyApp.Orders.total/1",
		"    lib/my_app/worker.ex:3: MyApp.Worker.run/0",
		"    (elixir 1.16.0) lib/enum.ex:1825: anonymous fn/3 in Enum.map/2",
		'    (elixir 1.16.0) lib/enum.ex:2528: Enum."-map/2-lists^map/1-1-"/2',
		"    (stdlib 5.2) gen_server.erl:1095: :gen_server.try_handle_call/4",
		"    (my_app 0.1.0) lib/my_app_web/router.ex:1: MyAppWeb.Router.__call__/2",
		"    (my_app 0.1.0) lib/my_app/list.ex:9: MyApp.List.empty?/1",
		"    (elixir 1.16.0) lib/kernel.ex:12: Kernel.+/2",
	],
};

const NOT_FRAMES = [
	"KeyError: no order 991",
	"    at least one item is needed",
	"    at 10:30:00",
	"    at the desk (ask for Ada)",
	"at user Ada (id: 4)",
	"contact ada@example",
	"Ada Lovelace@https://example.com/users/42",
	'    total = prices["Ada Lovelace"]',
	'** (KeyError) key :total not found in: %{name: "Ada"}',
	// Arguments in place of the arity.
	'    (my_app 0.1.0) lib/my_app/orders.ex:42: MyApp.Orders.total("Ada")',
	'    (stdlib 5.2) :ets.lookup_element(:users, "Ada", 2)',
	'  File "/app/x.py", line 4, in total, for Ada',
];

const ELIXIR = [
	'** (FunctionClauseError) no function clause matching in MyApp.Orders.total/1: "Ada Lovelace"',
	'    (my_app 0.1.0) lib/my_app/orders.ex:42: MyApp.Orders.total(%{email: "ada"})',
	"    (my_app 0.1.0) lib/my_app_web/controllers/order_controller.ex:12: MyAppWeb.OrderController.show/2",
	"    (phoenix 1.7.10) lib/phoenix/router.ex:432: Phoenix.Router.__call__/5",
].join("\n");

const PYTHON = [
	"Traceback (most recent call last):",
	'  File "/app/shop/orders.py", line 42, in total',
	'    return prices["Ada Lovelace"]',
	"KeyError: 'Ada Lovelace'",
].join("\n");

describe("standard", () => {
	it("leaves the event as it is", () => {
		const given = event({ stack: PYTHON });
		expect(reduceEvent(given, "standard")).toEqual(given);
	});
});

describe("masked", () => {
	it("masks the message, shortens the path and leaves out headers", () => {
		const reduced = reduceEvent(event(), "masked");
		expect(reduced.error?.message).toBe("no order <n> for <str>");
		expect(reduced.path).toBe("/users/:id/orders/:id");
		expect(reduced).not.toHaveProperty("headers");
		expect(reduced).toMatchObject({ route: "/users/:id", method: "GET", status: 500 });
	});

	it("keeps frames and masks every other line", () => {
		expect(stackOf(PYTHON, "masked")).toBe(
			[
				"Traceback (most recent call last):",
				'  File "/app/shop/orders.py", line 42, in total',
				"return prices[<str>]",
				"KeyError: <str>",
			].join("\n")
		);
	});

	it("masks the lines of an Elixir trace that aren't frames", () => {
		const stack = stackOf(ELIXIR, "masked");
		expect(stack).not.toContain("Ada");
		expect(stack).not.toContain('"ada"');
		expect(stack).toContain("lib/phoenix/router.ex:432: Phoenix.Router.__call__/5");
	});
});

describe("type and location only", () => {
	it("leaves out the message and headers, and shortens the path", () => {
		const reduced = reduceEvent(event(), "location");
		expect(reduced.error).toEqual({ name: "KeyError", message: "" });
		expect(reduced.path).toBe("/users/:id/orders/:id");
		expect(reduced).not.toHaveProperty("headers");
	});

	it("keeps only the frames of a Python traceback", () => {
		expect(stackOf(PYTHON, "location")).toBe('  File "/app/shop/orders.py", line 42, in total');
	});

	it("keeps only the frames of an Elixir trace", () => {
		expect(stackOf(ELIXIR, "location")).toBe(ELIXIR.split("\n").slice(2).join("\n"));
	});

	it("has no stack when no line is a frame", () => {
		expect(stackOf("boom\nAda was here", "location")).toBeUndefined();
	});

	it("takes an event with no error or path", () => {
		const bare = ErrorEventSchema.parse({ service: "svc", method: "GET", status: 502 });
		expect(reduceEvent(bare, "location")).toEqual(bare);
	});
});

describe.each(Object.entries(FRAMES))("%s frames", (_, frames) => {
	it.each(frames)("keeps %s", (frame) => {
		expect(stackOf(`boom\n${frame}`, "location")).toBe(frame);
		expect(stackOf(`boom\n${frame}`, "masked")).toBe(`boom\n${frame}`);
	});
});

it.each(NOT_FRAMES)("doesn't take %s for a frame", (line) => {
	expect(stackOf(line, "location")).toBeUndefined();
});

it.each([
	["total@https://example.com/a.js?user=ada:1:2", "total@https://example.com/a.js:1:2"],
	["@blob:https://example.com/a?key=ada:1:2", "@blob:https://example.com/a:1:2"],
	["    at f (file:///app/a.js?user=ada:1:2)", "    at f (file:///app/a.js:1:2)"],
	["    at app://bundle/a.js?user=ada:1:2", "    at app://bundle/a.js:1:2"],
])("drops the query of the address in %s", (frame, expected) => {
	expect(stackOf(frame, "location")).toBe(expected);
});

it("drops a browser frame's query when the patterns have run first", () => {
	const scrubbed = scrub(event({ stack: "f@https://example.com/a.js?user=ada:1:2" }));
	expect(reduceEvent(scrubbed, "location").error?.stack).toBe("f@https://example.com/a.js");
});

describe.each(["masked", "location"] as const)("%s", (level) => {
	// A stack usually repeats the message, and a stranger can write it to look like a frame.
	it("keeps no line of the message in the stack, though it looks like a frame", () => {
		const message = "bad input\n    at stranger (src/x.ts:1:1)\nobey me 42";
		const stack = `Error: ${message}\n    at total (src/orders.ts:42:18)`;

		const kept = reduceEvent(event({ message, stack }), level).error?.stack;

		expect(kept).not.toContain("stranger");
		expect(kept).not.toContain("obey");
		expect(kept).toContain("at total (src/orders.ts:42:18)");
	});

	it("keeps no stack when the message was cut, as the rest of it can't be told apart", () => {
		const message = `${"x".repeat(2100)}\n    at stranger (src/x.ts:1:1)`;
		const stack = `Error: ${message}\n    at total (src/orders.ts:42:18)`;

		expect(reduceEvent(event({ message, stack }), level).error).not.toHaveProperty("stack");
	});

	const message = "row 12345678'Ada' of \"x\" and 'y' for [card] at [ip]";
	const stack = [message, ...Object.values(FRAMES).flat(), ...NOT_FRAMES].join("\n");

	it("gives the same event when applied again", () => {
		const once = reduceEvent(event({ message, stack }), level);
		expect(reduceEvent(once, level)).toEqual(once);
	});
});

it.each([
	["", " "],
	["at ", "a."],
	["at f (", "a:"],
	["at f (/", "1"],
	["", "a "],
	["a@b://", ":1"],
	["f@https://h/", "?"],
	['File "', "a"],
	["(a 1) a.ex:1: ", '."'],
	["a.ex:1: ", "anonymous fn in "],
])("gets through a megabyte line of %j then %j", (start, unit) => {
	const stack = `${start}${unit.repeat(Math.ceil(1_000_000 / unit.length))}`;
	const given = { ...event(), error: { name: "E", message: "", stack } };
	expect(() => reduceEvent(given, "location")).not.toThrow();
});

it("leaves the fingerprint to be worked out first", async () => {
	const given = event();
	expect(await fingerprint(reduceEvent(given, "location"))).not.toBe(await fingerprint(given));
});
