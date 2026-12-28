import { readFileSync, writeFileSync } from "node:fs";

const KEYS = [
	"accountId",
	"hostname",
	"databaseId",
	"kvId",
	"emailFrom",
	"operatorEmail",
	"accessTeamDomain",
	"accessAud",
];
// Left out, the release's own default applies.
const OPTIONAL = {
	incidentRetentionDays: "INCIDENT_RETENTION_DAYS",
	auditRetentionDays: "AUDIT_RETENTION_DAYS",
	projektorMcpUrl: "PROJEKTOR_MCP_URL",
};
const MAY_BE_EMPTY = ["emailFrom", "operatorEmail"];
const DEFAULT_NAME = "flarebell";
const NAME_RULE =
	"name must be 1 to 40 characters: lowercase letters, digits and hyphens, starting with a letter and not ending with a hyphen";

const fail = (problems) => {
	console.error(`configure: ${problems.join("\n")}`);
	process.exit(1);
};

const args = process.argv.slice(2);
if (args.length !== 1) fail(["usage: node configure.mjs <values.json>"]);

let values;
try {
	values = JSON.parse(readFileSync(args[0], "utf8"));
} catch (err) {
	fail([`cannot read ${args[0]} as JSON: ${err.message}`]);
}
if (values === null || typeof values !== "object" || Array.isArray(values)) {
	fail([`${args[0]} must hold one JSON object`]);
}

const problems = [];
for (const key of Object.keys(values)) {
	if (!KEYS.includes(key) && key !== "name" && !(key in OPTIONAL)) {
		problems.push(`unknown key: ${key}`);
	}
}
for (const key in OPTIONAL) {
	if (key in values && typeof values[key] !== "string") problems.push(`${key} must be a string`);
}
for (const key of KEYS) {
	if (!(key in values)) problems.push(`missing key: ${key}`);
	else if (typeof values[key] !== "string") problems.push(`${key} must be a string`);
	else if (values[key].trim() === "" && !MAY_BE_EMPTY.includes(key)) {
		problems.push(`${key} must not be empty`);
	}
}

if ("name" in values) {
	if (typeof values.name !== "string") problems.push("name must be a string");
	else if (!/^[a-z][a-z0-9-]{0,39}$/.test(values.name) || values.name.endsWith("-")) {
		problems.push(NAME_RULE);
	}
}

const templatePath = new URL("wrangler.template.json", import.meta.url);
let config;
try {
	config = JSON.parse(readFileSync(templatePath, "utf8"));
} catch (err) {
	problems.push(`cannot read wrangler.template.json: ${err.message}`);
}

const find = (list, field, name) => (list ?? []).find((b) => b[field] === name);
const db = config && find(config.d1_databases, "binding", "DB");
const kv = config && find(config.kv_namespaces, "binding", "KV");
if (config && !db) problems.push('wrangler.template.json has no d1_databases binding "DB"');
if (config && !kv) problems.push('wrangler.template.json has no kv_namespaces binding "KV"');

const name = typeof values.name === "string" ? values.name : DEFAULT_NAME;
const renames = [];
if (config && name !== DEFAULT_NAME) {
	const queues = config.queues ?? {};
	const bucket = find(config.r2_buckets, "binding", "SAMPLES");
	const targets = [
		["queues producer ERROR_EVENTS", find(queues.producers, "binding", "ERROR_EVENTS"), "queue"],
		["queues producer NOTIFICATIONS", find(queues.producers, "binding", "NOTIFICATIONS"), "queue"],
		["consumer for error-events", find(queues.consumers, "queue", "error-events"), "queue"],
		["consumer for notifications", find(queues.consumers, "queue", "notifications"), "queue"],
		[
			"dead_letter_queue on the error-events consumer",
			find(queues.consumers, "queue", "error-events"),
			"dead_letter_queue",
		],
		[
			"dead_letter_queue on the notifications consumer",
			find(queues.consumers, "queue", "notifications"),
			"dead_letter_queue",
		],
		["r2_buckets binding SAMPLES", bucket, "bucket_name"],
	];
	for (const [label, object, field] of targets) {
		if (object?.[field]) renames.push({ object, field });
		else problems.push(`wrangler.template.json has no ${label}, so it cannot be renamed`);
	}
}

if (problems.length > 0) fail(problems);

if (name !== DEFAULT_NAME) {
	config.name = name;
	db.database_name = name;
	for (const { object, field } of renames) {
		object[field] = field === "bucket_name" ? `${name}-samples` : `${name}-${object[field]}`;
	}
}

config.account_id = values.accountId;
config.workers_dev = false;
config.routes = [{ pattern: values.hostname, custom_domain: true }];
db.database_id = values.databaseId;
kv.id = values.kvId;
config.vars = {
	...config.vars,
	ENVIRONMENT: "production",
	PUBLIC_URL: `https://${values.hostname}`,
	EMAIL_FROM: values.emailFrom,
	OPERATOR_EMAIL: values.operatorEmail,
	ACCESS_TEAM_DOMAIN: values.accessTeamDomain,
	ACCESS_AUD: values.accessAud,
};
for (const [key, variable] of Object.entries(OPTIONAL)) {
	if (key in values) config.vars[variable] = values[key];
}

writeFileSync(new URL("wrangler.json", import.meta.url), `${JSON.stringify(config, null, "\t")}\n`);
console.log("Wrote wrangler.json");
