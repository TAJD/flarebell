import type { ErrorEvent } from "@flarebell/shared";
import { Hono } from "hono";
import { consumeErrorEvents } from "./consumer";
import type { Env } from "./env";
import type { QueuedNotification } from "./incident-types";
import { consumeNotifications } from "./notifier";
import { reportSelf } from "./notifier/self";

export { ReportEntrypoint } from "./entrypoint";
export { Incident } from "./incident";

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
	c.executionCtx.waitUntil(reportSelf(c.env, `${c.req.method} ${c.req.path}`, err));
	return c.json({ error: "Internal Server Error" }, 500);
});

app.get("/health", (c) => c.json({ ok: true }));

export default {
	fetch: app.fetch,
	async queue(batch, env) {
		switch (batch.queue) {
			case "error-events":
				return consumeErrorEvents(batch as MessageBatch<ErrorEvent>, env);
			case "notifications":
				return consumeNotifications(batch as MessageBatch<QueuedNotification>, env);
			default:
				throw new Error(`No consumer for queue ${batch.queue}`);
		}
	},
} satisfies ExportedHandler<Env>;
