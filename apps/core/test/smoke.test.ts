import { env, SELF } from "cloudflare:test";
import { describe, expect, it } from "vitest";
import { version } from "../../../package.json";

it("serves /health with the version from the root package.json", async () => {
	const res = await SELF.fetch("https://flarebell.test/health");
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ ok: true, version });
	expect(version).toMatch(/^\d+\.\d+\.\d+/);
});

it("sends the root URL to the alerts", async () => {
	const res = await SELF.fetch("https://flarebell.test/", { redirect: "manual" });
	expect(res.status).toBe(302);
	expect(res.headers.get("Location")).toBe("/admin/alerts");
});

describe("an unknown path", () => {
	const html = { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" };

	it("gets an HTML page in a browser", async () => {
		const res = await SELF.fetch("https://flarebell.test/nope", { headers: html });
		expect(res.status).toBe(404);
		expect(res.headers.get("Content-Type")).toContain("text/html");
		expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const text = await res.text();
		expect(text).toContain("<h1>Page not found</h1>");
		expect(text).toContain('<a class="link" href="/admin/alerts">Go to the alerts</a>');
	});

	it("gets JSON without text/html, under /v1 and for other methods", async () => {
		for (const [path, init] of [
			["/nope", {}],
			["/nope", { headers: { Accept: "application/json" } }],
			["/v1/nope", { headers: html }],
			["/nope", { method: "POST", headers: html }],
		] as const) {
			const res = await SELF.fetch(`https://flarebell.test${path}`, init);
			expect(res.status).toBe(404);
			expect(await res.json()).toEqual({ error: "Not found" });
		}
	});
});

it("has every binding the worker declares", () => {
	const { DB, KV, SAMPLES, INCIDENT, ERROR_EVENTS, NOTIFICATIONS, EMAIL } = env;
	for (const binding of [DB, KV, SAMPLES, INCIDENT, ERROR_EVENTS, NOTIFICATIONS, EMAIL]) {
		expect(binding).toBeDefined();
	}
});
