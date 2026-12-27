import { ErrorEventSchema } from "@flarebell/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import guide from "../../apps/docs/src/content/docs/send-browser.md?raw";
import checks from "./browser-guide/browser-report.ts?raw";
import { errors } from "./browser-guide/errors";
import hono from "./browser-guide/errors.ts?raw";
import { flarebell } from "./browser-guide/flarebell";
import { reportBrowserError } from "./browser-guide/server";
import server from "./browser-guide/server.ts?raw";

const SITE = "https://shop.example";
const GOOD = {
	name: "TypeError",
	message: "no basket",
	stack: `TypeError: no basket\n    at total (${SITE}/assets/app.js:1:64)`,
	path: "/products/red-rug",
};

interface Sent {
	origin?: string | null;
	body?: string;
	address?: string;
}

function request({ origin = SITE, body = JSON.stringify(GOOD), address = "192.0.2.1" }: Sent) {
	return new Request(`${SITE}/errors`, {
		method: "POST",
		headers: { ...(origin && { Origin: origin }), "CF-Connecting-IP": address },
		body,
	});
}

const stackFrom = (address: string) => `TypeError: no basket\n    at total (${address}:1:64)`;
const report = (change: object) => JSON.stringify({ ...GOOD, ...change });

const REFUSED: [string, Sent][] = [
	["another site's page", { origin: "https://evil.example" }],
	["a request with no origin", { origin: null }],
	["a body over 16 KB", { body: report({ message: "x".repeat(16 * 1024) }) }],
	["a body over 16 KB in bytes", { body: report({ message: "€".repeat(6000) }) }],
	["a body that isn't JSON", { body: "name=TypeError" }],
	["a body that is JSON but no report", { body: "null" }],
	["an empty body", { body: "" }],
	["a script from elsewhere", { body: report({ stack: stackFrom("https://evil.example/a.js") }) }],
	["a look-alike address", { body: report({ stack: stackFrom(`${SITE}.evil.example/a.js`) }) }],
	["a report with no stack", { body: report({ stack: undefined }) }],
];

const ACCEPTED: [string, string][] = [
	["the CDN", stackFrom("https://cdn.shop.example/app.js")],
	["Firefox or Safari", `total@${SITE}/assets/app.js:1:64\n`],
	["a frame below the browser's own", `at new Locale (<anonymous>)\n    at ${SITE}/a.js:1:2`],
];

let seen: unknown[];
let visits = 0;

describe.each(["Hono", "client.ts"])("the guide's server, with %s", (kind) => {
	let allow: boolean;
	let keys: string[];

	beforeEach(() => {
		seen = [];
		keys = [];
		allow = true;
		// A visitor of its own, so that one test's reports don't count against another's.
		visits += 1;
		vi.spyOn(flarebell, "report").mockImplementation((thrown, context) => {
			expect(thrown).toBeInstanceOf(Error);
			const { name, message, stack } = thrown as Error;
			seen.push({ ...context, error: { name, message, stack } });
		});
	});
	afterEach(() => vi.restoreAllMocks());

	async function post(sent: Sent = {}) {
		const address = sent.address ?? `192.0.2.${visits}`;
		if (kind === "client.ts") return reportBrowserError(request(sent), address);
		const waiting: Promise<unknown>[] = [];
		const env = {
			FLAREBELL: {
				report: async (event: object) => {
					seen.push(event);
				},
			},
			BROWSER_LIMIT: {
				limit: async ({ key }: { key: string }) => {
					keys.push(key);
					return { success: allow };
				},
			},
		};
		const ctx = {
			waitUntil: (p: Promise<unknown>) => waiting.push(p),
			passThroughOnException: () => {},
			props: {},
		};
		const res = await errors.fetch(request({ ...sent, address }), env, ctx);
		await Promise.all(waiting);
		return res;
	}

	it("passes on the four fields and no others", async () => {
		const res = await post({ body: report({ service: "other", count: 1000, fingerprint: "x" }) });
		expect(res.status).toBe(204);
		const { path, ...error } = GOOD;
		const event = { errorKind: "browser", path, error };
		expect(seen).toEqual([kind === "Hono" ? { service: "my-api", ...event } : event]);
		ErrorEventSchema.parse({ service: "my-api", ...(seen[0] as object) });
	});

	it.each(ACCEPTED)("passes on a report with a script from %s", async (_, stack) => {
		await post({ body: report({ stack }) });
		expect(seen).toHaveLength(1);
	});

	it.each(REFUSED)("drops %s, and still answers 204", async (_, sent) => {
		expect((await post(sent)).status).toBe(204);
		expect(seen).toEqual([]);
	});

	// A pattern that backtracks across lines takes minutes on this, and the test times out.
	it("is quick with a stack made to be slow", async () => {
		await post({ body: report({ stack: "\n".repeat(3000) + " ".repeat(3000) }) });
		expect(seen).toEqual([]);
	});

	it("reads only text", async () => {
		await post({ body: report({ name: 7, message: { toString: "x" }, path: ["/a"] }) });
		expect(seen[0]).toMatchObject({ path: "", error: { name: "Error", message: "" } });
	});

	if (kind === "Hono") {
		it("limits each visitor's address, and drops what is over", async () => {
			allow = false;
			expect((await post({ address: "198.51.100.7" })).status).toBe(204);
			expect(keys).toEqual(["198.51.100.7"]);
			expect(seen).toEqual([]);
		});
	} else {
		it("takes 60 reports a minute from everyone together", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-12-27T11:00:00Z"));
			for (let i = 0; i < 70; i++) await post({ address: `203.0.113.${i}` });
			expect(seen).toHaveLength(60);
			vi.useRealTimers();
		});

		it("takes no more than 60 when they arrive together", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-12-27T12:00:00Z"));
			await Promise.all(Array.from({ length: 70 }, (_, i) => post({ address: `203.0.113.${i}` })));
			expect(seen).toHaveLength(60);
			vi.useRealTimers();
		});

		it("doesn't count refused reports toward the 60", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-12-27T13:00:00Z"));
			for (let i = 0; i < 60; i++) {
				await post({ address: `203.0.113.${i}`, origin: "https://evil.example" });
			}
			await post({ address: "203.0.113.99" });
			expect(seen).toHaveLength(1);
			vi.useRealTimers();
		});

		it("takes 10 reports a minute from each visitor", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-12-27T10:00:00Z"));
			for (let i = 0; i < 12; i++) expect((await post()).status).toBe(204);
			expect(seen).toHaveLength(10);
			await post({ address: "198.51.100.7" });
			expect(seen).toHaveLength(11);
			vi.advanceTimersByTime(60_000);
			await post();
			expect(seen).toHaveLength(12);
			vi.useRealTimers();
		});
	}
});

it("the guide shows the server code that is tested here", () => {
	const lf = (text: string) => text.replace(/\r/g, "");
	const shown = [...lf(guide).matchAll(/^```ts\n([\s\S]*?)^```$/gm)].map(([, code]) => code);
	for (const tested of [checks, hono, server]) {
		expect(shown).toContain(lf(tested).replace(/^\t+/gm, (tabs) => "  ".repeat(tabs.length)));
	}
});
