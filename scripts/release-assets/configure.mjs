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
const MAY_BE_EMPTY = ["emailFrom", "operatorEmail"];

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
	if (!KEYS.includes(key)) problems.push(`unknown key: ${key}`);
}
for (const key of KEYS) {
	if (!(key in values)) problems.push(`missing key: ${key}`);
	else if (typeof values[key] !== "string") problems.push(`${key} must be a string`);
	else if (values[key].trim() === "" && !MAY_BE_EMPTY.includes(key)) {
		problems.push(`${key} must not be empty`);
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

if (problems.length > 0) fail(problems);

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

writeFileSync(new URL("wrangler.json", import.meta.url), `${JSON.stringify(config, null, "\t")}\n`);
console.log("Wrote wrangler.json");
