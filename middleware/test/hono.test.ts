import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { flarebell } from "../hono";

const report = vi.fn<(event: ErrorEventInput) => Promise<unknown>>();
const VERSION = { id: "a1b2c3", tag: "v1.2.3", timestamp: "2026-12-18T14:00:00Z" };

let pending: Promise<unknown>[];

type Bindings = { FLAREBELL?: object; CF_VERSION_METADATA?: object; ENVIRONMENT?: string };

function createApp() {
	const app = new Hono<{ Bindings: Bindings }>();
	app.use(flarebell({ service: "api" }));
	app.get("/throws/:id", (c) => {
		throw new TypeError(`Cannot load item ${c.req.param("id")}`);
	});
	app.get("/returns/:code", (c) => c.text("nope", Number(c.req.param("code")) as 500));
	return app;
}

async function get(
	app: ReturnType<typeof createApp>,
	path: string,
	env: Bindings = { FLAREBELL: { report }, CF_VERSION_METADATA: VERSION }
) {
	const ctx = {
		waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
		passThroughOnException() {},
		props: {},
	};
	return app.request(path, {}, env, ctx as never);
}

const settle = () => Promise.all(pending);
const reported = () => report.mock.calls.map(([event]) => event);

beforeEach(() => {
	vi.useFakeTimers();
	pending = [];
	report.mockReset().mockResolvedValue({ accepted: true });
	vi.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("what gets reported", () => {
	it("reports a thrown error with its route, version and stack, and leaves the response alone", async () => {
		const res = await get(createApp(), "/throws/42?token=s3cret");
		expect(res.status).toBe(500);
		expect(await res.text()).toBe("Internal Server Error");
		await settle();
		expect(reported()).toEqual([
			{
				service: "api",
				environment: undefined,
				route: "/throws/:id",
				path: "/throws/42",
				method: "GET",
				status: 500,
				error: {
					name: "TypeError",
					message: "Cannot load item 42",
					stack: expect.stringContaining("hono.test.ts"),
				},
				version: VERSION,
				count: 1,
			},
		]);
		expect(ErrorEventSchema.parse(reported()[0]).environment).toBe("production");
	});

	it("reports a returned 5xx without an error", async () => {
		await get(createApp(), "/returns/503");
		expect(reported()).toMatchObject([{ status: 503, route: "/returns/:code", error: undefined }]);
	});

	it.each(["/missing", "/returns/404", "/returns/200"])("ignores %s", async (path) => {
		await get(createApp(), path);
		expect(report).not.toHaveBeenCalled();
	});

	it("ignores an error the app turns into a 4xx", async () => {
		const app = createApp();
		app.onError((_, c) => c.json({ error: "Bad input" }, 400));
		expect((await get(app, "/throws/1")).status).toBe(400);
		const other = createApp();
		other.get("/forbidden", () => {
			throw new HTTPException(403);
		});
		expect((await get(other, "/forbidden")).status).toBe(403);
		expect(report).not.toHaveBeenCalled();
	});

	it("keeps the app's own error response", async () => {
		const app = createApp();
		app.onError((_, c) => c.json({ error: "Internal Server Error" }, 500));
		const res = await get(app, "/throws/1");
		expect(await res.json()).toEqual({ error: "Internal Server Error" });
		expect(report).toHaveBeenCalledTimes(1);
	});

	it("names the matched route inside a nested app", async () => {
		const app = createApp();
		const nested = new Hono<{ Bindings: Bindings }>();
		nested.use("*", (_, next) => next());
		nested.get("/items/:id", () => {
			throw new Error("nested");
		});
		app.route("/v1", nested);
		await get(app, "/v1/items/7");
		expect(reported()[0].route).toBe("/v1/items/:id");
	});

	it("reports something thrown that isn't an Error, and lets it through", async () => {
		const app = createApp();
		app.get("/string", () => {
			throw "just text";
		});
		await expect(get(app, "/string")).rejects.toBe("just text");
		expect(reported()[0].error).toEqual({ name: "NonErrorThrown", message: "just text" });
	});

	it("sends the environment the app names", async () => {
		const app = new Hono<{ Bindings: Bindings }>();
		app.use(
			flarebell<{ Bindings: Bindings }>({ service: "api", environment: (env) => env.ENVIRONMENT })
		);
		app.get("/", (c) => c.text("", 500));
		await get(app, "/", { FLAREBELL: { report }, ENVIRONMENT: "staging" });
		expect(reported()[0].environment).toBe("staging");
	});

	it("scrubs emails and query strings, and caps the stack", async () => {
		const app = createApp();
		app.get("/leaky", () => {
			const err = new Error("no ada@example.com at https://api.test/x?key=s3cret");
			err.stack = `Error: ada@example.com\n${"    at f (a.ts:1:1)\n".repeat(1000)}`;
			throw err;
		});
		await get(app, "/leaky");
		const { error } = reported()[0];
		expect(error?.message).toBe("no [email] at https://api.test/x");
		expect(error?.stack).not.toContain("ada@");
		expect(error?.stack?.length).toBeLessThanOrEqual(4096);
	});
});

describe("when reporting fails", () => {
	it.each<[string, Bindings]>([
		["the binding rejects", { FLAREBELL: { report: () => Promise.reject(new Error("down")) } }],
		[
			"the binding throws",
			{
				FLAREBELL: {
					report: () => {
						throw new Error("down");
					},
				},
			},
		],
		["the binding is missing", {}],
	])("answers as usual when %s", async (_, env) => {
		const res = await get(createApp(), "/returns/500", env);
		expect(res.status).toBe(500);
		expect(await res.text()).toBe("nope");
		await expect(settle()).resolves.toBeDefined();
	});

	it("answers as usual without an execution context", async () => {
		const res = await createApp().request("/returns/500", {}, { FLAREBELL: { report } });
		expect(res.status).toBe(500);
	});

	it("doesn't wait for a slow report", async () => {
		report.mockReturnValue(new Promise(() => {}));
		expect((await get(createApp(), "/returns/500")).status).toBe(500);
	});
});

describe("repeats", () => {
	it("sends the first at once and counts the rest into one report per 10 seconds", async () => {
		const app = createApp();
		for (let i = 0; i < 500; i++) await get(app, `/throws/${i}`);
		expect(reported().map((e) => e.count)).toEqual([1]);

		await vi.advanceTimersByTimeAsync(9_999);
		expect(report).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(reported().map((e) => e.count)).toEqual([1, 499]);

		await get(app, "/throws/1");
		expect(report).toHaveBeenCalledTimes(2);
		await vi.advanceTimersByTimeAsync(10_000);
		expect(reported().map((e) => e.count)).toEqual([1, 499, 1]);

		await vi.advanceTimersByTimeAsync(10_000);
		await get(app, "/throws/1");
		expect(reported().map((e) => e.count)).toEqual([1, 499, 1, 1]);
	});

	it("carries the count over if the runtime dropped the delayed report", async () => {
		const app = createApp();
		for (let i = 0; i < 4; i++) await get(app, "/returns/500");
		vi.clearAllTimers();
		vi.setSystemTime(Date.now() + 60_000);
		await get(app, "/returns/500");
		expect(reported().map((e) => e.count)).toEqual([1, 4]);
	});

	it("keeps different errors apart exactly when Flarebell would", async () => {
		const app = createApp();
		app.get("/kinds/:kind", (c) => {
			const kind = c.req.param("kind");
			if (kind === "range") throw new RangeError("too big");
			throw new Error(kind === "a" ? `user "x" has 3 items` : `user "y" has 14 items`);
		});
		app.get("/files/*", (c) => c.text("", 502));
		app.all("*", (c) => c.text("", 500));
		const paths = [
			"/throws/1",
			"/throws/2",
			"/kinds/a",
			"/kinds/range",
			"/returns/500",
			"/returns/503",
			"/files/a",
			"/files/b",
			"/unrouted/12345",
			"/unrouted/67890",
			"/unrouted/abc",
		];
		const sent: ErrorEventInput[] = [];
		for (const path of paths) {
			report.mockClear();
			await get(app, path);
			await vi.advanceTimersByTimeAsync(10_000);
			sent.push(...reported());
			await vi.advanceTimersByTimeAsync(10_000);
		}
		expect(sent).toHaveLength(paths.length);
		const distinct = new Set(
			await Promise.all(sent.map((event) => fingerprint(ErrorEventSchema.parse(event))))
		).size;

		report.mockClear();
		for (const path of paths) await get(app, path);
		expect(report).toHaveBeenCalledTimes(distinct);
	});
});
