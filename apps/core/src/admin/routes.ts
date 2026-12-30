import { type Context, Hono } from "hono";
import { ValidationError } from "../services/errors";
import { type AdminEnv, requireAccess } from "./access";
import { alertPages } from "./alerts";
import { appPages } from "./apps";
import { ctxOf } from "./forms";
import { keyPages } from "./keys";
import { operations, runOperation } from "./operations";
import { projektorPages } from "./projektor";
import { statusBanner, statusPages } from "./status";
import { teamPages } from "./teams";

const STATUS = { GET: 200, POST: 201, PATCH: 200 } as const;

export const admin = new Hono<AdminEnv>();

admin.use(requireAccess, statusBanner);

admin.get("/", (c) => c.redirect("/admin/alerts"));
admin.route("/alerts", alertPages);
admin.route("/apps", appPages);
admin.route("/team", teamPages);
admin.route("/keys", keyPages);
admin.route("/projektor", projektorPages);
admin.route("/status", statusPages);

async function readBody(c: Context<AdminEnv>): Promise<object> {
	const isJson = c.req.header("Content-Type")?.split(";")[0].trim() === "application/json";
	const body = isJson ? await c.req.json<unknown>().catch(() => undefined) : undefined;
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new ValidationError([{ field: "", message: "Send a JSON object as application/json" }]);
	}
	return body;
}

for (const operation of operations) {
	const { method, path } = operation;
	if (!method || !path) continue;
	admin.on(method, path, async (c) => {
		const body = method === "POST" || method === "PATCH" ? await readBody(c) : {};
		const result = await runOperation(operation, ctxOf(c), { ...body, ...c.req.param() });
		return method === "DELETE" ? c.body(null, 204) : c.json(result as object, STATUS[method]);
	});
}
