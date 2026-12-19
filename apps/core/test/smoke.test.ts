import { env, SELF } from "cloudflare:test";
import { expect, it } from "vitest";
import { version } from "../../../package.json";

it("serves /health with the version from the root package.json", async () => {
	const res = await SELF.fetch("https://flarebell.test/health");
	expect(res.status).toBe(200);
	expect(await res.json()).toEqual({ ok: true, version });
	expect(version).toMatch(/^\d+\.\d+\.\d+/);
});

it("has every binding the worker declares", () => {
	const { DB, KV, SAMPLES, INCIDENT, ERROR_EVENTS, NOTIFICATIONS, EMAIL } = env;
	for (const binding of [DB, KV, SAMPLES, INCIDENT, ERROR_EVENTS, NOTIFICATIONS, EMAIL]) {
		expect(binding).toBeDefined();
	}
});
