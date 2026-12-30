import type { ErrorEvent } from "@flarebell/shared";
import { Hono } from "hono";
import { routePath } from "hono/route";
import { version } from "../../../package.json";
import { demoOnly } from "./admin/demo";
import { notFoundPage } from "./admin/not-found";
import { admin } from "./admin/routes";
import { verify } from "./admin/verify";
import { api } from "./api/routes";
import { consumeErrorEvents } from "./consumer";
import type { Env } from "./env";
import { serviceErrorResponse } from "./http/error-adapter";
import type { QueuedNotification } from "./incident-types";
import { ingest } from "./ingest/routes";
import { consumeNotifications } from "./notifier";
import { sendCatchUps } from "./notifier/catch-up";
import { reportSelf } from "./notifier/self";
import { ServiceError } from "./services/errors";
import { cleanUp } from "./services/retention";

export { ReportEntrypoint } from "./entrypoint";
export { Incident } from "./incident";
export { TokenReplay } from "./ingest/replay";

const app = new Hono<{ Bindings: Env }>();

app.onError((err, c) => {
	if (err instanceof ServiceError) return serviceErrorResponse(c, err);
	c.executionCtx.waitUntil(reportSelf(c.env, `${c.req.method} ${routePath(c, -1)}`, err));
	return c.json({ error: "Internal Server Error" }, 500);
});

const isApi = (path: string) => /^\/(v1|api)(\/|$)/.test(path);

app.notFound((c) => {
	if (
		c.req.method === "GET" &&
		!isApi(c.req.path) &&
		c.req.header("Accept")?.includes("text/html")
	) {
		return notFoundPage.fetch(c.req.raw, c.env);
	}
	return c.json({ error: "Not found" }, 404);
});

app.use(demoOnly);

app.get("/", (c) => c.redirect("/admin/alerts"));
app.get("/health", (c) => c.json({ ok: true, version }));
app.route("/admin", admin);
app.route("/verify", verify);
app.route("/v1", ingest);
app.route("/api", api);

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
	async scheduled({ scheduledTime }, env) {
		try {
			await sendCatchUps(env);
		} finally {
			await cleanUp(env, scheduledTime);
		}
	},
} satisfies ExportedHandler<Env>;
