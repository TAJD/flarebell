import { Hono } from "hono";
import type { Env } from "./env";

export { Incident } from "./incident";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));

export default {
	fetch: app.fetch,
	async queue(batch) {
		throw new Error(`No consumer for queue ${batch.queue}`);
	},
} satisfies ExportedHandler<Env>;
