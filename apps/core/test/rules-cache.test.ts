import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import {
	clearServiceConfig,
	DEFAULT_RULE,
	getServiceConfig,
	pickRule,
	type ServiceConfig,
} from "../src/rules-cache";
import { seedService } from "./helpers";

const addRule = (service: string, count: number) =>
	env.DB.prepare(
		`INSERT INTO rules (id, org_id, service_id, params_json, created_at, updated_at)
		VALUES (?, 'default', ?, ?, 1, 1)`
	)
		.bind(crypto.randomUUID(), service, JSON.stringify({ count, windowMin: 10 }))
		.run();

describe("getServiceConfig", () => {
	beforeAll(async () => {
		await seedService("cached");
		await seedService("kv-down");
		await seedService("foreign", "other-org");
	});

	it("caches the rules until they are cleared", async () => {
		expect(await getServiceConfig(env, "cached")).toMatchObject({
			id: "cached",
			alertEnvironments: ["production"],
			rules: [],
		});
		await addRule("cached", 2);
		expect((await getServiceConfig(env, "cached"))?.rules).toEqual([]);

		await clearServiceConfig(env, "cached");
		expect((await getServiceConfig(env, "cached"))?.rules).toEqual([
			{
				count: 2,
				windowMin: 10,
				cooldownMin: 30,
				resolveAfterMin: 30,
				hourlyCap: 20,
				enabled: true,
				autoResolve: true,
				routePattern: null,
			},
		]);
	});

	it("caches for 60 seconds, including a service that doesn't exist", async () => {
		const puts: unknown[][] = [];
		const KV = {
			get: async () => null,
			put: async (...args: unknown[]) => void puts.push(args),
		} as unknown as KVNamespace;
		expect(await getServiceConfig({ ...env, KV }, "missing")).toBeNull();
		expect(puts).toEqual([["service:default:missing", '{"config":null}', { expirationTtl: 60 }]]);
	});

	it("reads D1 when KV is down or over its daily limit", async () => {
		const down = () => Promise.reject(new Error("KV limit exceeded"));
		const KV = { get: down, put: down } as unknown as KVNamespace;
		expect(await getServiceConfig({ ...env, KV }, "kv-down")).toMatchObject({ id: "kv-down" });
	});

	it("doesn't see another org's service", async () => {
		expect(await getServiceConfig(env, "foreign")).toBeNull();
		expect(await getServiceConfig(env, "foreign", "other-org")).toMatchObject({ id: "foreign" });
	});
});

describe("pickRule", () => {
	const rule = (routePattern: string | null, count: number) => ({
		...DEFAULT_RULE,
		routePattern,
		count,
	});
	const config = (...rules: ServiceConfig["rules"]): ServiceConfig => ({
		id: "s",
		orgId: "default",
		name: "s",
		alertEnvironments: ["production"],
		rules,
	});
	const all = config(
		rule(null, 1),
		rule("/api/*", 2),
		rule("/api/import", 3),
		rule("/api/import/*", 4)
	);

	it.each([
		["/other", 1],
		["/api/issues", 2],
		["/api/import", 3],
		["/api/import/csv", 4],
	])("picks the most specific rule for %s", (route, count) => {
		expect(pickRule(all, route)).toEqual({ ...DEFAULT_RULE, count });
	});

	it.each(["/a/b*", "/a/bc*"])("picks an exact rule over %s, listed either way round", (wild) => {
		const rules = [rule(wild, 1), rule("/a/bc", 2)];
		for (const listed of [rules, [...rules].reverse()]) {
			expect(pickRule(config(...listed), "/a/bc")).toEqual({ ...DEFAULT_RULE, count: 2 });
		}
	});

	it("uses the defaults when nothing matches", () => {
		expect(pickRule(config(), "/x")).toEqual(DEFAULT_RULE);
		expect(pickRule(config(rule("/api/import", 3)), "/x")).toEqual(DEFAULT_RULE);
	});

	it("keeps a switched-off rule off", () => {
		const off = { ...rule("/noisy", 1), enabled: false };
		expect(pickRule(config(rule(null, 1), off), "/noisy").enabled).toBe(false);
	});
});
