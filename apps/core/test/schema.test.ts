import { env } from "cloudflare:test";
import { beforeAll, describe, expect, it } from "vitest";
import shareMessages from "../migrations/0020_share_messages.sql?raw";
import type { RuleRow, ServiceRow } from "../src/db/schema";

const TABLES = [
	"audit_log",
	"deployments",
	"incidents",
	"notifications",
	"rules",
	"services",
	"team_members",
	"teams",
];

const run = (sql: string, ...params: unknown[]) =>
	env.DB.prepare(sql)
		.bind(...params)
		.run();

const addRule = (id: string, org: string, service: string, pattern: string | null) =>
	run(
		"INSERT INTO rules (id, org_id, service_id, route_pattern, created_at, updated_at) VALUES (?, ?, ?, ?, 1, 1)",
		id,
		org,
		service,
		pattern
	);

beforeAll(async () => {
	for (const org of ["a", "b"]) {
		await run("INSERT INTO teams VALUES (?, ?, 'core', 1, 1)", `team-${org}`, org);
		await run(
			"INSERT INTO services (id, org_id, team_id, name, created_at, updated_at) VALUES (?, ?, ?, 'api', 1, 1)",
			`svc-${org}`,
			org,
			`team-${org}`
		);
	}
});

describe("0001_init", () => {
	it.each(TABLES)("creates %s with a required org_id", async (table) => {
		const { results } = await env.DB.prepare(`PRAGMA table_info(${table})`).all<{
			name: string;
			notnull: number;
		}>();
		expect(results.find((c) => c.name === "org_id")).toMatchObject({ notnull: 1 });
	});

	it("defaults a service to alerting on production only", async () => {
		const row = await env.DB.prepare(
			"SELECT * FROM services WHERE id = 'svc-a'"
		).first<ServiceRow>();
		expect(JSON.parse(row?.alert_environments_json ?? "")).toEqual(["production"]);
	});

	it("gives a rule the design's default thresholds", async () => {
		await addRule("r1", "a", "svc-a", null);
		const row = await env.DB.prepare("SELECT * FROM rules WHERE id = 'r1'").first<RuleRow>();
		expect(row).toMatchObject({
			kind: "count",
			cooldown_min: 30,
			resolve_after_min: 30,
			hourly_cap: 20,
			enabled: 1,
		});
		expect(JSON.parse(row?.params_json ?? "")).toEqual({ count: 5, windowMin: 5 });
	});

	it("allows one service-wide rule and one per route", async () => {
		await addRule("r2", "b", "svc-b", null);
		await addRule("r3", "b", "svc-b", "/api/import");
		await expect(addRule("r4", "b", "svc-b", null)).rejects.toThrow(/UNIQUE/);
		await expect(addRule("r5", "b", "svc-b", "/api/import")).rejects.toThrow(/UNIQUE/);
	});

	it("keeps names unique within an org, not across orgs", async () => {
		await expect(run("INSERT INTO teams VALUES ('x', 'a', 'core', 1, 1)")).rejects.toThrow(
			/UNIQUE/
		);
	});

	it("refuses to delete a team that still owns a service", async () => {
		await expect(run("DELETE FROM teams WHERE id = 'team-a'")).rejects.toThrow(/FOREIGN KEY/);
	});

	it("records a message once per recipient", async () => {
		const log = (id: string, recipient: string) =>
			run(
				"INSERT INTO notifications (id, org_id, message_id, recipient, transition, status, sent_at) VALUES (?, 'a', 'm1', ?, 'open', 'sent', 1)",
				id,
				recipient
			);
		await log("n1", "ada@example.com");
		await log("n2", "bob@example.com");
		await expect(log("n3", "ada@example.com")).rejects.toThrow(/UNIQUE/);
	});

	it("keeps the error-message setting of an app that had it for webhooks", async () => {
		await run("UPDATE services SET webhook_messages = 1 WHERE id = 'svc-a'");
		const copy = shareMessages.split(";").find((statement) => statement.includes("UPDATE "));

		await run(copy as string);

		const row = await env.DB.prepare(
			"SELECT share_messages FROM services WHERE id = 'svc-a'"
		).first();
		expect(row).toEqual({ share_messages: 1 });
	});
});
