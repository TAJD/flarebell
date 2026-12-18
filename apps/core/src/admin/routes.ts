import { type Context, Hono } from "hono";
import { DEFAULT_ORG_ID } from "../db/schema";
import { ValidationError } from "../services/errors";
import { type AdminEnv, requireAccess } from "./access";
import { alertPages } from "./alerts";
import { appPages } from "./apps";
import { operations } from "./operations";

const STATUS = { GET: 200, POST: 201, PATCH: 200 } as const;

export const admin = new Hono<AdminEnv>();

admin.use(requireAccess);

admin.get("/", (c) => c.redirect("/admin/alerts"));
admin.route("/alerts", alertPages);
admin.route("/apps", appPages);

async function readBody(c: Context<AdminEnv>): Promise<object> {
	const isJson = c.req.header("Content-Type")?.split(";")[0].trim() === "application/json";
	const body = isJson ? await c.req.json<unknown>().catch(() => undefined) : undefined;
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw new ValidationError([{ field: "", message: "Send a JSON object as application/json" }]);
	}
	return body;
}

for (const { method, path, input, run } of operations) {
	admin.on(method, path, async (c) => {
		const body = method === "POST" || method === "PATCH" ? await readBody(c) : {};
		const parsed = input.safeParse({ ...body, ...c.req.param() });
		if (!parsed.success) throw ValidationError.fromZod(parsed.error);
		const ctx = { env: c.env, orgId: DEFAULT_ORG_ID, actor: c.get("actor") };
		const result = await run(ctx, parsed.data);
		return method === "DELETE" ? c.body(null, 204) : c.json(result as object, STATUS[method]);
	});
}
