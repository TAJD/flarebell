import { spawn, spawnSync } from "node:child_process";
import { copyFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

const ROOT = join(import.meta.dirname, "..", "..", "..");
const PRELOAD = pathToFileURL(join(import.meta.dirname, "fixtures", "redirect-fetch.mjs")).href;

const ACCOUNT_ID = "0000000000000000000000000000aaaa";
const TOKEN = "fake-token-do-not-print-0123456789";
const VALUES = {
	accountId: ACCOUNT_ID,
	hostname: "flarebell.example.com",
	databaseId: "11111111-1111-1111-1111-111111111111",
	kvId: "22222222222222222222222222222222",
	emailFrom: "",
	operatorEmail: "ops@example.com",
	accessTeamDomain: "example.cloudflareaccess.com",
	accessAud: "fake-aud-tag",
};

type LiveConsumer = {
	type: string;
	script: string;
	dead_letter_queue?: string;
	settings: Record<string, number>;
};
type LiveQueue = { queue_name: string; consumers: LiveConsumer[] };
type ConfigConsumer = {
	queue: string;
	max_batch_size: number;
	max_batch_timeout: number;
	max_retries: number;
	retry_delay?: number;
	max_concurrency?: number;
	dead_letter_queue: string;
};
type Config = {
	name: string;
	triggers: { crons: string[] };
	queues: { consumers: ConfigConsumer[] };
};
type Live = {
	crons: string[];
	queues: LiveQueue[];
	schedulesStatus?: number;
	queuesStatus?: number;
};

let dir: string;
let server: Server;
let live: Live;
let config: Config;
let requests: { url: string; auth: string | undefined }[];

const liveFor = (cfg: Config): Live => ({
	crons: [...cfg.triggers.crons],
	queues: cfg.queues.consumers.map((c) => ({
		queue_name: c.queue,
		consumers: [
			{
				type: "worker",
				script: cfg.name,
				dead_letter_queue: c.dead_letter_queue,
				settings: {
					batch_size: c.max_batch_size,
					max_wait_time_ms: c.max_batch_timeout * 1000,
					max_retries: c.max_retries,
					retry_delay: c.retry_delay ?? 0,
					...(c.max_concurrency === undefined ? {} : { max_concurrency: c.max_concurrency }),
				},
			},
		],
	})),
});

const reply = (res: import("node:http").ServerResponse, status: number, body: unknown) => {
	res.writeHead(status, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
};

const handle = (req: IncomingMessage, res: import("node:http").ServerResponse) => {
	requests.push({ url: req.url ?? "", auth: req.headers.authorization });
	const url = req.url ?? "";
	if (url === `/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${config.name}/schedules`) {
		if (live.schedulesStatus) {
			return reply(res, live.schedulesStatus, {
				success: false,
				errors: [{ code: 10000, message: "Authentication error" }],
			});
		}
		return reply(res, 200, {
			success: true,
			result: { schedules: live.crons.map((cron) => ({ cron })) },
		});
	}
	if (url === `/client/v4/accounts/${ACCOUNT_ID}/queues?per_page=100`) {
		if (live.queuesStatus) {
			return reply(res, live.queuesStatus, {
				success: false,
				errors: [{ code: 10000, message: "Authentication error" }],
			});
		}
		return reply(res, 200, { success: true, result: live.queues });
	}
	reply(res, 404, { success: false, errors: [{ code: 7003, message: "No route" }] });
};

const run = (env: Record<string, string | undefined> = { CLOUDFLARE_API_TOKEN: TOKEN }) =>
	new Promise<{ status: number | null; stdout: string; stderr: string }>((resolve) => {
		const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
		const child = spawn(process.execPath, ["--import", PRELOAD, join(dir, "check-live.mjs")], {
			env: { PATH: process.env.PATH, TEST_API_ORIGIN: origin, ...env } as NodeJS.ProcessEnv,
		});
		let stdout = "";
		let stderr = "";
		child.stdout.on("data", (d) => (stdout += d));
		child.stderr.on("data", (d) => (stderr += d));
		child.on("close", (status) => resolve({ status, stdout, stderr }));
	});

const consumerOf = (queue: string) =>
	live.queues.find((q) => q.queue_name === queue)?.consumers[0] as LiveConsumer;

beforeEach(async () => {
	dir = mkdtempSync(join(tmpdir(), "flarebell-check-live-"));
	for (const file of ["configure.mjs", "check-live.mjs"]) {
		copyFileSync(join(ROOT, "scripts", "release-assets", file), join(dir, file));
	}
	const template = spawnSync(
		process.execPath,
		[
			join(ROOT, "scripts", "make-wrangler-template.mjs"),
			join(ROOT, "apps", "core", "wrangler.toml"),
			join(dir, "wrangler.template.json"),
		],
		{ encoding: "utf8", cwd: ROOT }
	);
	expect(template.status, template.stderr).toBe(0);
	writeFileSync(join(dir, "values.json"), JSON.stringify(VALUES));
	const configured = spawnSync(
		process.execPath,
		[join(dir, "configure.mjs"), join(dir, "values.json")],
		{ encoding: "utf8" }
	);
	expect(configured.status, configured.stderr).toBe(0);
	config = JSON.parse(readFileSync(join(dir, "wrangler.json"), "utf8"));
	live = liveFor(config);
	requests = [];
	server = createServer(handle);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
});

afterEach(async () => {
	await new Promise((resolve) => server.close(resolve));
	rmSync(dir, { recursive: true, force: true });
});

describe("check-live.mjs", () => {
	it("passes when live matches the config, with read-only requests", async () => {
		const result = await run();
		expect(result.status, result.stderr).toBe(0);
		expect(result.stdout.trim().split("\n")).toHaveLength(1);
		expect(requests.map((r) => r.url).sort()).toEqual([
			`/client/v4/accounts/${ACCOUNT_ID}/queues?per_page=100`,
			`/client/v4/accounts/${ACCOUNT_ID}/workers/scripts/${config.name}/schedules`,
		]);
		for (const request of requests) expect(request.auth).toBe(`Bearer ${TOKEN}`);
	});

	it("accepts the live crons in a different order", async () => {
		const extra = "0 3 * * *";
		config.triggers.crons = [...config.triggers.crons, extra];
		writeFileSync(join(dir, "wrangler.json"), JSON.stringify(config));
		live.crons = [extra, ...live.crons];
		const result = await run();
		expect(result.status, result.stderr).toBe(0);
	});

	const settings: [string, (c: LiveConsumer) => void, RegExp][] = [
		[
			"max_batch_size",
			(c) => (c.settings.batch_size += 1),
			/max_batch_size: expected \d+, live \d+/,
		],
		[
			"max_batch_timeout",
			(c) => (c.settings.max_wait_time_ms += 1000),
			/max_batch_timeout: expected \d+, live \d+/,
		],
		["max_retries", (c) => (c.settings.max_retries += 1), /max_retries: expected 30, live 31/],
		[
			"dead_letter_queue",
			(c) => (c.dead_letter_queue = "other-dlq"),
			/dead_letter_queue: expected "[^"]+", live "other-dlq"/,
		],
		["retry_delay", (c) => (c.settings.retry_delay += 1), /retry_delay: expected 30, live 31/],
	];

	it.each(settings)("reports a wrong %s", async (key, change, message) => {
		change(consumerOf("error-events"));
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(`queue error-events ${key}`);
		expect(result.stderr).toMatch(message);
	});

	it("reports a wrong max_concurrency", async () => {
		consumerOf("notifications").settings.max_concurrency = 5;
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/queue notifications max_concurrency: expected 1, live 5/);
	});

	it("reports a max_concurrency that is not set live", async () => {
		delete consumerOf("notifications").settings.max_concurrency;
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/max_concurrency: expected 1, live unset/);
	});

	it("ignores a live setting the config does not set", async () => {
		consumerOf("error-events").settings.max_concurrency = 7;
		const result = await run();
		expect(result.status, result.stderr).toBe(0);
	});

	it("reports a missing schedule", async () => {
		live.crons = [];
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/schedule "\*\/5 \* \* \* \*": expected, but not live/);
	});

	it("reports an extra schedule", async () => {
		live.crons.push("0 3 * * *");
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/schedule "0 3 \* \* \*": live, but not expected/);
	});

	it("reports every difference on its own line", async () => {
		live.crons = [];
		consumerOf("error-events").settings.max_retries = 1;
		consumerOf("notifications").settings.batch_size = 9;
		const result = await run();
		const lines = result.stderr.trim().split("\n").slice(1);
		expect(lines).toHaveLength(3);
	});

	it("reports a missing consumer", async () => {
		live.queues.find((q) => q.queue_name === "notifications")!.consumers = [];
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/queue notifications: no consumer for flarebell/);
	});

	it("reports a missing queue", async () => {
		live.queues = live.queues.filter((q) => q.queue_name !== "notifications");
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/queue notifications: expected, but not found/);
	});

	it("does not count a consumer that belongs to another script", async () => {
		consumerOf("notifications").script = "someone-else";
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/queue notifications: no consumer for flarebell/);
	});

	it.each([
		["schedules", { schedulesStatus: 403 }],
		["queues", { queuesStatus: 403 }],
	])("fails on an API error from %s", async (_name, change) => {
		Object.assign(live, change);
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/failed with HTTP 403: Authentication error/);
	});

	it("fails without a token and makes no request", async () => {
		const result = await run({});
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/CLOUDFLARE_API_TOKEN/);
		expect(requests).toHaveLength(0);
	});

	it("fails when wrangler.json is unreadable", async () => {
		rmSync(join(dir, "wrangler.json"));
		const result = await run();
		expect(result.status).toBe(1);
		expect(result.stderr).toMatch(/cannot read wrangler\.json/);
	});

	it("never prints the token", async () => {
		const outputs = [await run()];
		live.crons = [];
		outputs.push(await run());
		Object.assign(live, { schedulesStatus: 403 });
		outputs.push(await run());
		for (const result of outputs) {
			expect(result.stdout + result.stderr).not.toContain(TOKEN);
		}
	});
});
