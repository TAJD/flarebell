import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const SOURCE_TOML = join(ROOT, "apps", "core", "wrangler.toml");

const VALUES = {
	accountId: "0000000000000000000000000000aaaa",
	hostname: "flarebell.example.com",
	databaseId: "11111111-1111-1111-1111-111111111111",
	kvId: "22222222222222222222222222222222",
	emailFrom: "",
	operatorEmail: "ops@example.com",
	accessTeamDomain: "example.cloudflareaccess.com",
	accessAud: "fake-aud-tag",
};

let dir: string;

const run = (...args: string[]) =>
	spawnSync(process.execPath, [join(dir, "configure.mjs"), ...args], { encoding: "utf8" });

const writeValues = (values: unknown) => {
	const path = join(dir, "values.json");
	writeFileSync(path, typeof values === "string" ? values : JSON.stringify(values));
	return path;
};

const output = () => JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));

const makeTemplate = (source = SOURCE_TOML) => {
	const result = spawnSync(
		process.execPath,
		[
			join(ROOT, "scripts", "make-wrangler-template.mjs"),
			source,
			join(dir, "wrangler.template.json"),
		],
		{ encoding: "utf8", cwd: ROOT }
	);
	expect(result.status, result.stderr).toBe(0);
};

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "flarebell-configure-"));
	copyFileSync(
		join(ROOT, "scripts", "release-assets", "configure.mjs"),
		join(dir, "configure.mjs")
	);
	makeTemplate();
});

afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

describe("configure.mjs", () => {
	it("builds a full config from the real wrangler.toml", () => {
		const result = run(writeValues(VALUES));
		expect(result.status, result.stderr).toBe(0);
		const config = output();

		expect(config.main).toBe("worker.js");
		expect(config.no_bundle).toBe(true);
		// Without it, a webhook's request to the same Cloudflare zone skips the zone's own rules.
		expect(config.compatibility_flags).toEqual(["global_fetch_strictly_public"]);
		expect(config.account_id).toBe(VALUES.accountId);
		expect(config.workers_dev).toBe(false);
		expect(config.routes).toEqual([{ pattern: VALUES.hostname, custom_domain: true }]);
		expect(config.d1_databases).toEqual([
			{
				binding: "DB",
				database_name: "flarebell",
				migrations_dir: "migrations",
				database_id: VALUES.databaseId,
			},
		]);
		expect(config.kv_namespaces).toEqual([{ binding: "KV", id: VALUES.kvId }]);
		expect(config.vars).toEqual({
			ENVIRONMENT: "production",
			PUBLIC_URL: "https://flarebell.example.com",
			EMAIL_FROM: "",
			OPERATOR_EMAIL: "ops@example.com",
			ACCESS_TEAM_DOMAIN: VALUES.accessTeamDomain,
			ACCESS_AUD: VALUES.accessAud,
			INCIDENT_RETENTION_DAYS: "180",
			AUDIT_RETENTION_DAYS: "365",
		});
		expect(config.triggers).toEqual({ crons: ["*/5 * * * *"] });
		expect(config.queues.consumers).toHaveLength(2);
		expect(config.queues.producers).toHaveLength(2);
		expect(config.r2_buckets).toHaveLength(1);
		expect(config.durable_objects.bindings).toHaveLength(2);
		expect(config.ratelimits).toHaveLength(2);
		expect(config.send_email).toEqual([{ name: "EMAIL" }]);
		expect(config.assets).toEqual({ directory: "./public" });
	});

	it("sets how long records are kept, when the values file says", () => {
		const result = run(writeValues({ ...VALUES, incidentRetentionDays: "730" }));
		expect(result.status, result.stderr).toBe(0);
		expect(output().vars).toMatchObject({
			INCIDENT_RETENTION_DAYS: "730",
			AUDIT_RETENTION_DAYS: "365",
		});
		const bad = run(writeValues({ ...VALUES, auditRetentionDays: 730 }));
		expect(bad.stderr).toContain("auditRetentionDays must be a string");
	});

	it("sets the Projektor address, when the values file gives it", () => {
		const projektorMcpUrl = "https://projektor.example.com/mcp/ws";
		const result = run(writeValues({ ...VALUES, projektorMcpUrl }));
		expect(result.status, result.stderr).toBe(0);
		expect(output().vars).toMatchObject({ PROJEKTOR_MCP_URL: projektorMcpUrl });
	});

	it("passes a setting added to the template through untouched", () => {
		const extended = join(dir, "extended.toml");
		const added = readFileSync(SOURCE_TOML, "utf8").replace(
			'crons = ["*/5 * * * *"]',
			'crons = ["*/5 * * * *", "0 3 * * *"]'
		);
		writeFileSync(extended, `${added}\n[observability]\nenabled = true\n`);
		makeTemplate(extended);

		expect(run(writeValues(VALUES)).status).toBe(0);
		const config = output();
		expect(config.triggers.crons).toEqual(["*/5 * * * *", "0 3 * * *"]);
		expect(config.observability).toEqual({ enabled: true });
	});

	const failures: [string, () => string[], RegExp[]][] = [
		["no arguments", () => [], [/usage/]],
		["two arguments", () => [writeValues(VALUES), "extra"], [/usage/]],
		["a missing file", () => [join(dir, "nope.json")], [/cannot read/]],
		["unreadable JSON", () => [writeValues("{ not json")], [/cannot read .* as JSON/]],
		["a JSON array", () => [writeValues([])], [/must hold one JSON object/]],
		["null", () => [writeValues("null")], [/must hold one JSON object/]],
		["a missing key", () => [writeValues({ ...VALUES, kvId: undefined })], [/missing key: kvId/]],
		["an unknown key", () => [writeValues({ ...VALUES, extra: "x" })], [/unknown key: extra/]],
		[
			"a non-string value",
			() => [writeValues({ ...VALUES, accountId: 5 })],
			[/accountId must be a string/],
		],
		[
			"an empty hostname",
			() => [writeValues({ ...VALUES, hostname: "" })],
			[/hostname must not be empty/],
		],
		[
			"a blank accessAud",
			() => [writeValues({ ...VALUES, accessAud: "  " })],
			[/accessAud must not be empty/],
		],
		[
			"every problem at once",
			() => [writeValues({ ...VALUES, accountId: "", kvId: 1, extra: "x", emailFrom: undefined })],
			[
				/accountId must not be empty/,
				/kvId must be a string/,
				/unknown key: extra/,
				/missing key: emailFrom/,
			],
		],
	];

	it.each(failures)("rejects %s and writes nothing", (_name, args, messages) => {
		const result = run(...args());
		expect(result.status).not.toBe(0);
		for (const message of messages) expect(result.stderr).toMatch(message);
		expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
	});

	it("allows empty emailFrom and operatorEmail", () => {
		const result = run(writeValues({ ...VALUES, emailFrom: "", operatorEmail: "" }));
		expect(result.status, result.stderr).toBe(0);
		expect(output().vars.OPERATOR_EMAIL).toBe("");
	});

	it("fails when the template lacks a binding", () => {
		const template = JSON.parse(readFileSync(join(dir, "wrangler.template.json"), "utf8"));
		template.d1_databases[0].binding = "OTHER";
		delete template.kv_namespaces;
		writeFileSync(join(dir, "wrangler.template.json"), JSON.stringify(template));

		const result = run(writeValues(VALUES));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/"DB"/);
		expect(result.stderr).toMatch(/"KV"/);
		expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
	});

	describe("name", () => {
		const generate = (values: unknown) => {
			const result = run(writeValues(values));
			expect(result.status, result.stderr).toBe(0);
			return readFileSync(join(dir, "wrangler.json"), "utf8");
		};

		it("leaves the output byte-for-byte alone for flarebell", () => {
			const without = generate(VALUES);
			expect(generate({ ...VALUES, name: "flarebell" })).toBe(without);
		});

		it("renames every resource and changes nothing else", () => {
			const base = JSON.parse(generate(VALUES));
			const renamed = JSON.parse(generate({ ...VALUES, name: "fb-test" }));

			expect(renamed.name).toBe("fb-test");
			expect(renamed.d1_databases[0].database_name).toBe("fb-test");
			expect(renamed.r2_buckets[0].bucket_name).toBe("fb-test-samples");
			expect(renamed.queues.producers.map((p: { queue: string }) => p.queue)).toEqual([
				"fb-test-error-events",
				"fb-test-notifications",
			]);
			expect(
				renamed.queues.consumers.map((c: { queue: string; dead_letter_queue: string }) => [
					c.queue,
					c.dead_letter_queue,
				])
			).toEqual([
				["fb-test-error-events", "fb-test-error-events-dlq"],
				["fb-test-notifications", "fb-test-notifications-dlq"],
			]);

			base.name = renamed.name;
			base.d1_databases[0].database_name = renamed.d1_databases[0].database_name;
			base.r2_buckets = renamed.r2_buckets;
			base.queues = renamed.queues;
			expect(renamed).toEqual(base);
		});

		it.each(["", "Upper", "1abc", "-abc", "abc-", "ab_c", "ab c", "a".repeat(41)])(
			"refuses the name %j and names the rule",
			(name) => {
				const result = run(writeValues({ ...VALUES, name }));
				expect(result.status).not.toBe(0);
				expect(result.stderr).toMatch(/name must be 1 to 40 characters/);
				expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
			}
		);

		it("accepts a name of 40 characters", () => {
			expect(run(writeValues({ ...VALUES, name: "a".repeat(40) })).status).toBe(0);
		});

		it("refuses a name that is not a string", () => {
			const result = run(writeValues({ ...VALUES, name: 5 }));
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/name must be a string/);
		});

		it("fails when the template lacks something it must rename", () => {
			const template = JSON.parse(readFileSync(join(dir, "wrangler.template.json"), "utf8"));
			template.r2_buckets[0].binding = "OTHER";
			template.queues.producers[0].binding = "OTHER";
			delete template.queues.consumers[1].dead_letter_queue;
			writeFileSync(join(dir, "wrangler.template.json"), JSON.stringify(template));

			const result = run(writeValues({ ...VALUES, name: "fb-test" }));
			expect(result.status).not.toBe(0);
			expect(result.stderr).toMatch(/r2_buckets binding SAMPLES/);
			expect(result.stderr).toMatch(/queues producer ERROR_EVENTS/);
			expect(result.stderr).toMatch(/dead_letter_queue on the notifications consumer/);
			expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
		});

		it("does not need those entries when the name is the default", () => {
			const template = JSON.parse(readFileSync(join(dir, "wrangler.template.json"), "utf8"));
			delete template.r2_buckets;
			writeFileSync(join(dir, "wrangler.template.json"), JSON.stringify(template));
			expect(run(writeValues(VALUES)).status).toBe(0);
		});
	});

	it("fails when there is no template", () => {
		rmSync(join(dir, "wrangler.template.json"));
		const result = run(writeValues(VALUES));
		expect(result.status).not.toBe(0);
		expect(result.stderr).toMatch(/wrangler\.template\.json/);
		expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
	});
});
