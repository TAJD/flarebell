import { env } from "cloudflare:test";
import { beforeAll } from "vitest";
import { MIGRATIONS } from "./migrations";

beforeAll(async () => {
	const statements = MIGRATIONS.flatMap((sql) => sql.split(";"))
		.map((s) => s.trim())
		.filter(Boolean);
	await env.DB.batch(statements.map((s) => env.DB.prepare(s)));
});
