import type { ErrorEvent } from "@flarebell/shared";
import { Hono } from "hono";
import { routePath } from "hono/route";
import { version } from "../../../package.json";
import { admin } from "./admin/routes";
import { verify } from "./admin/verify";
import { consumeErrorEvents } from "./consumer";
import type { Env } from "./env";
import { serviceErrorResponse } from "./http/error-adapter";
import type { QueuedNotification } from "./incident-types";
import { ingest } from "./ingest/routes";
import { consumeNotifications } from "./notifier";
import { sendCatchUps } from "./notifier/catch-up";
import { reportSelf } from "./notifier/self";
import { ServiceError } from "./services/errors";

export { ReportEntrypoint } from "./entrypoint";
export { Incident } from "./incident";
export { TokenReplay } from "./ingest/replay";

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
	if (err instanceof ServiceError) return serviceErrorResponse(c, err);
	c.executionCtx.waitUntil(reportSelf(c.env, `${c.req.method} ${routePath(c, -1)}`, err));
	return c.json({ error: "Internal Server Error" }, 500);
});

app.notFound((c) => c.json({ error: "Not found" }, 404));

app.get("/health", (c) => c.json({ ok: true, version }));
app.route("/admin", admin);
app.route("/verify", verify);
app.route("/v1", ingest);

const isQueue = (queue: string, base: string) => queue === base || queue.endsWith(`-${base}`);

export default {
	fetch: app.fetch,
	async queue(batch, env) {
		if (isQueue(batch.queue, "error-events")) {
			return consumeErrorEvents(batch as MessageBatch<ErrorEvent>, env);
		}
		if (isQueue(batch.queue, "notifications")) {
			return consumeNotifications(batch as MessageBatch<QueuedNotification>, env);
		}
		throw new Error(`No consumer for queue ${batch.queue}`);
	},
	async scheduled(_controller, env) {
		await sendCatchUps(env);
	},
} satisfies ExportedHandler<Env>;
