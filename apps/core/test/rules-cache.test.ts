import { env } from "cloudflare:test";
import type { ErrorKind } from "@flarebell/shared";
import { beforeAll, describe, expect, it } from "vitest";
import {
	clearServiceConfig,
	compareRules,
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
				errorKind: null,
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

	it("finds an app whatever the capitals, but not another org's", async () => {
		await seedService("Demo-Shop");
		expect(await getServiceConfig(env, "demo-shop")).toMatchObject({ name: "Demo-Shop" });
		expect(await getServiceConfig(env, "demo_shop")).toBeNull();
		expect(await getServiceConfig(env, "FOREIGN")).toBeNull();
	});

	it("prefers the exact name where two apps differ only in capitals, then the older", async () => {
		await seedService("twin");
		await seedService("Twin");
		await env.DB.prepare("UPDATE services SET created_at = 2 WHERE id = 'twin'").run();
		for (const [reported, found] of [
			["twin", "twin"],
			["Twin", "Twin"],
			["TWIN", "Twin"],
		]) {
			expect((await getServiceConfig(env, reported))?.id).toBe(found);
		}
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
	const kinded = (errorKind: ErrorKind, routePattern: string | null, count: number) => ({
		...rule(routePattern, count),
		errorKind,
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
		expect(pickRule(all, route, "request")).toEqual({ ...DEFAULT_RULE, count });
	});

	it.each(["/a/b*", "/a/bc*"])("picks an exact rule over %s, listed either way round", (wild) => {
		const rules = [rule(wild, 1), rule("/a/bc", 2)];
		for (const listed of [rules, [...rules].reverse()]) {
			expect(pickRule(config(...listed), "/a/bc", "request")).toEqual({
				...DEFAULT_RULE,
				count: 2,
			});
		}
	});

	it("uses the defaults when nothing matches", () => {
		expect(pickRule(config(), "/x", "request")).toEqual(DEFAULT_RULE);
		expect(pickRule(config(rule("/api/import", 3)), "/x", "request")).toEqual(DEFAULT_RULE);
	});

	it("keeps a switched-off rule off", () => {
		const off = { ...rule("/noisy", 1), enabled: false };
		expect(pickRule(config(rule(null, 1), off), "/noisy", "request").enabled).toBe(false);
	});

	const byKind = [
		rule(null, 1),
		kinded("job", null, 2),
		rule("Shop.Workers.*", 3),
		kinded("job", "Shop.Workers.*", 4),
		rule("Shop.Workers.Backup", 5),
		kinded("log", "Shop.Workers.*", 6),
		kinded("job", "Shop.*", 7),
	];

	it.each([
		["Elsewhere", "request", 1],
		["Elsewhere", "job", 2],
		["Shop.Workers.Digest", "request", 3],
		["Shop.Workers.Digest", "job", 4],
		["Shop.Workers.Digest", "log", 6],
		["Shop.Workers.Backup", "job", 5],
		["Shop.Mailer", "job", 7],
		["Shop.Mailer", "browser", 1],
	] as const)("picks for %s, a %s, whichever way the rules are listed", (route, kind, count) => {
		for (const listed of [byKind, [...byKind].reverse()]) {
			expect(pickRule(config(...listed), route, kind)).toEqual({ ...DEFAULT_RULE, count });
		}
	});

	it("orders rules as they apply", () => {
		expect([...byKind].sort(compareRules).map((r) => r.count)).toEqual([5, 4, 6, 3, 7, 2, 1]);
	});
});
