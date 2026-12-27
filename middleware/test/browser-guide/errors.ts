import { Hono } from "hono";
import { readReport } from "./browser-report";

interface Env {
	FLAREBELL: { report(event: object): Promise<unknown> };
	BROWSER_LIMIT: { limit(options: { key: string }): Promise<{ success: boolean }> };
}

export const errors = new Hono<{ Bindings: Env }>();

errors.post("/errors", async (c) => {
	try {
		// Cloudflare counts each address for a minute. Your app stores nothing.
		const key = c.req.header("CF-Connecting-IP") ?? "";
		const { success } = await c.env.BROWSER_LIMIT.limit({ key });
		const report = success ? await readReport(c.req.raw) : undefined;
		if (report) {
			const { path, ...error } = report;
			const event = { service: "my-api", errorKind: "browser", path, error };
			c.executionCtx.waitUntil(c.env.FLAREBELL.report(event).catch(() => {}));
		}
	} catch {}
	return c.body(null, 204);
});
