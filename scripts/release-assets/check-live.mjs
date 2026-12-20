import { readFileSync } from "node:fs";

const API = "https://api.cloudflare.com/client/v4";

const fail = (message) => {
	console.error(`check-live: ${message}`);
	process.exit(1);
};

const token = process.env.CLOUDFLARE_API_TOKEN;
if (!token) fail("set CLOUDFLARE_API_TOKEN to a Cloudflare API token that can read Workers scripts");

let config;
try {
	config = JSON.parse(readFileSync(new URL("wrangler.json", import.meta.url), "utf8"));
} catch (err) {
	fail(`cannot read wrangler.json: ${err.message}`);
}

const get = async (path) => {
	let response;
	let body;
	try {
		response = await fetch(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
		body = await response.json();
	} catch (err) {
		fail(`request to ${path} failed: ${err.message}`);
	}
	if (!response.ok || body.success === false) {
		const detail = (body.errors ?? []).map((e) => e.message).join("; ");
		fail(`request to ${path} failed with HTTP ${response.status}${detail ? `: ${detail}` : ""}`);
	}
	return body.result;
};

const account = `/accounts/${config.account_id}`;
const differences = [];
const show = (value) => (value === undefined ? "unset" : JSON.stringify(value));

const expectedCrons = config.triggers?.crons ?? [];
const live = await get(`${account}/workers/scripts/${config.name}/schedules`);
const liveCrons = (live?.schedules ?? []).map((s) => s.cron);
for (const cron of expectedCrons) {
	if (!liveCrons.includes(cron)) differences.push(`schedule ${show(cron)}: expected, but not live`);
}
for (const cron of liveCrons) {
	if (!expectedCrons.includes(cron)) differences.push(`schedule ${show(cron)}: live, but not expected`);
}

const SETTINGS = [
	["max_batch_size", "batch_size", 1],
	["max_batch_timeout", "max_wait_time_ms", 1000],
	["max_retries", "max_retries", 1],
	["dead_letter_queue", "dead_letter_queue", 1],
	["retry_delay", "retry_delay", 1],
	["max_concurrency", "max_concurrency", 1],
];

const wanted = config.queues?.consumers ?? [];
if (wanted.length > 0) {
	const queues = await get(`${account}/queues?per_page=100`);
	for (const consumer of wanted) {
		const queue = queues.find((q) => q.queue_name === consumer.queue);
		if (!queue) {
			differences.push(`queue ${consumer.queue}: expected, but not found`);
			continue;
		}
		const found = (queue.consumers ?? []).find((c) => c.script === config.name);
		if (!found) {
			differences.push(`queue ${consumer.queue}: no consumer for ${config.name}`);
			continue;
		}
		for (const [key, liveKey, scale] of SETTINGS) {
			if (consumer[key] === undefined) continue;
			const raw = key === "dead_letter_queue" ? found[liveKey] : found.settings?.[liveKey];
			const liveValue = typeof raw === "number" ? raw / scale : raw;
			if (consumer[key] !== liveValue) {
				differences.push(
					`queue ${consumer.queue} ${key}: expected ${show(consumer[key])}, live ${show(liveValue)}`
				);
			}
		}
	}
}

if (differences.length > 0) {
	console.error(`check-live: live ${config.name} differs from wrangler.json:\n${differences.join("\n")}`);
	process.exit(1);
}
console.log(`check-live: live ${config.name} matches wrangler.json`);
