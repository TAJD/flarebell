// Writes the settings and the made-up alerts for a public, read-only demo of Flarebell.
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { demoData } from "./demo-data.mts";

const KEYS = ["accountId", "hostname", "databaseId"];
const NAME = "flarebell-demo";

const fail = (message) => {
	console.error(`demo: ${message}`);
	process.exit(1);
};
const here = (file) => fileURLToPath(new URL(file, import.meta.url));
const readJson = (path) => {
	try {
		return JSON.parse(readFileSync(path, "utf8"));
	} catch (err) {
		return fail(`cannot read ${path} as JSON: ${err.message}`);
	}
};

const args = process.argv.slice(2);
if (args.length !== 1) fail("usage: node demo.mjs <values.json>");
const values = readJson(args[0]);
const isText = (value) => typeof value === "string" && value.trim() !== "";
if (
	Object.keys(values ?? {}).sort().join() !== [...KEYS].sort().join() ||
	!KEYS.every((key) => isText(values[key]))
) {
	fail(`${args[0]} must hold ${KEYS.join(", ")} and nothing else, each a non-empty string`);
}

const template = readJson(here("wrangler.template.json"));
const { main, no_bundle, compatibility_date, compatibility_flags, assets } = template;
const { d1_databases, r2_buckets, durable_objects, migrations, version_metadata } = template;

// Named one by one, so that a binding added later, or the one that sends email, isn't in the demo.
const config = {
	name: NAME,
	account_id: values.accountId,
	workers_dev: true,
	main,
	no_bundle,
	compatibility_date,
	compatibility_flags,
	assets,
	d1_databases: [{ ...d1_databases[0], database_name: NAME, database_id: values.databaseId }],
	r2_buckets: [{ ...r2_buckets[0], bucket_name: `${NAME}-samples` }],
	durable_objects,
	migrations,
	version_metadata,
	triggers: { crons: [] },
	vars: {
		ENVIRONMENT: "production",
		PUBLIC_URL: `https://${values.hostname}`,
		PUBLIC_READ_ONLY: "true",
	},
};

const { sql, objects } = demoData(Math.floor(Date.now() / 1000));
mkdirSync(here("demo"), { recursive: true });
const uploads = Object.entries(objects).map(([key, value]) => {
	const file = here(`demo/${key.replaceAll("/", "-")}`);
	writeFileSync(file, JSON.stringify(value));
	return { key, file };
});
writeFileSync(here("demo/alerts.sql"), `${sql.join("\n")}\n`);
writeFileSync(here("demo/objects.json"), `${JSON.stringify(uploads, null, "\t")}\n`);
writeFileSync(here("wrangler.json"), `${JSON.stringify(config, null, "\t")}\n`);
console.log("Wrote wrangler.json, demo/alerts.sql and demo/objects.json");
