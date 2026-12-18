import type { ErrorEvent } from "@flarebell/shared";
import { Hono } from "hono";
import { consumeErrorEvents } from "./consumer";
import type { Env } from "./env";

export { ReportEntrypoint } from "./entrypoint";
export { Incident } from "./incident";

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => c.json({ ok: true }));

export default {
	fetch: app.fetch,
	async queue(batch, env) {
		switch (batch.queue) {
			case "error-events":
				return consumeErrorEvents(batch as MessageBatch<ErrorEvent>, env);
			default:
				throw new Error(`No consumer for queue ${batch.queue}`);
		}
	},
} satisfies ExportedHandler<Env>;
