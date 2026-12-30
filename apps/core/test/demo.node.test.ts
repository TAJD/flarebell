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
const VALUES = {
	accountId: "0000000000000000000000000000aaaa",
	hostname: "flarebell-demo.example.workers.dev",
	databaseId: "11111111-1111-1111-1111-111111111111",
};

let dir: string;

const run = (values: unknown) => {
	const path = join(dir, "values.json");
	writeFileSync(path, JSON.stringify(values));
	return spawnSync(process.execPath, [join(dir, "demo.mjs"), path], { encoding: "utf8" });
};
const read = (file: string) => readFileSync(join(dir, file), "utf8");

beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), "flarebell-demo-"));
	for (const file of ["demo.mjs", "demo-data.mts"]) {
		copyFileSync(join(ROOT, "scripts", "release-assets", file), join(dir, file));
	}
	const made = spawnSync(
		process.execPath,
		[
			join(ROOT, "scripts", "make-wrangler-template.mjs"),
			join(ROOT, "apps", "core", "wrangler.toml"),
			join(dir, "wrangler.template.json"),
		],
		{ encoding: "utf8", cwd: ROOT }
	);
	expect(made.status, made.stderr).toBe(0);
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("demo.mjs", () => {
	it("writes settings that can't send email, take errors or run on a schedule", () => {
		const result = run(VALUES);
		expect(result.status, result.stderr).toBe(0);
		expect(result.stderr).toBe("");
		const config = JSON.parse(read("wrangler.json"));
		expect(config).toMatchObject({
			name: "flarebell-demo",
			account_id: VALUES.accountId,
			workers_dev: true,
			main: "worker.js",
			no_bundle: true,
			d1_databases: [{ binding: "DB", database_name: "flarebell-demo" }],
			r2_buckets: [{ binding: "SAMPLES", bucket_name: "flarebell-demo-samples" }],
			triggers: { crons: [] },
			vars: { PUBLIC_URL: `https://${VALUES.hostname}`, PUBLIC_READ_ONLY: "true" },
		});
		for (const left of ["send_email", "queues", "kv_namespaces", "routes"]) {
			expect(config).not.toHaveProperty(left);
		}
	});

	it("writes the alerts and a list of files to upload", () => {
		expect(run(VALUES).status).toBe(0);
		expect(read("demo/alerts.sql")).toContain("INSERT INTO incidents");
		const uploads: { key: string; file: string }[] = JSON.parse(read("demo/objects.json"));
		expect(uploads.length).toBeGreaterThan(10);
		for (const { file } of uploads) expect(existsSync(file), file).toBe(true);
	});

	it.each([
		["a missing value", { ...VALUES, databaseId: undefined }],
		["an empty value", { ...VALUES, hostname: " " }],
		["a setting it doesn't know", { ...VALUES, emailFrom: "alerts@example.com" }],
		["null", null],
	])("refuses %s and writes nothing", (_name, values) => {
		const result = run(values);
		expect(result.status).toBe(1);
		expect(result.stderr).toContain("accountId, hostname, databaseId");
		expect(existsSync(join(dir, "wrangler.json"))).toBe(false);
	});
});
