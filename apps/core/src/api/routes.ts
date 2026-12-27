// The API for tools and agents. It takes a key only, so no cookie or Access token counts here.

import { type Context, Hono } from "hono";
import { type ApiRoute, alertOperations } from "../admin/operations";
import { DEFAULT_ORG_ID } from "../db/schema";
import { readLimited } from "../ingest/body";
import { findKey, KEY_SHAPE, markKeyUsed } from "../services/api-keys";
import { keyActor } from "../services/context";
import { ValidationError } from "../services/errors";
import { mcp } from "./mcp";
import { type AlertOperation, type ApiEnv, MAX_BODY_BYTES, runAlert } from "./run";

const RATE_LIMIT_PERIOD_SEC = 60;

export const api = new Hono<ApiEnv>();

function refuse(c: Context<ApiEnv>, reason: string, keyId?: string) {
	console.warn(JSON.stringify({ event: "api_key_refused", reason, keyId }));
	c.header("WWW-Authenticate", "Bearer");
	return c.json({ error: "Unauthorized" }, 401);
}

api.use("*", async (c, next) => {
	c.header("Cache-Control", "no-store");
	const key = /^Bearer (.+)$/.exec(c.req.header("Authorization") ?? "")?.[1];
	if (!key || !KEY_SHAPE.test(key)) return refuse(c, key ? "malformed" : "missing");
	const found = await findKey(c.env, DEFAULT_ORG_ID, key);
	if (!found.ok) return refuse(c, found.reason, found.keyId);

	try {
		const limited = await c.env.API_LIMIT?.limit({ key: found.keyId });
		if (limited && !limited.success) {
			c.header("Retry-After", String(RATE_LIMIT_PERIOD_SEC));
			return c.json({ error: "Too many requests. Retry later." }, 429);
		}
	} catch (err) {
		console.error("API rate limiter failed, letting the request through", { err: String(err) });
	}
	await markKeyUsed(c.env, DEFAULT_ORG_ID, found);
	c.set("ctx", {
		env: c.env,
		orgId: DEFAULT_ORG_ID,
		actor: keyActor(found.name),
		access: { apps: found.apps, actions: found.actions },
	});
	await next();
});

async function readBody(c: Context<ApiEnv>): Promise<object> {
	const refused = (message: string) => new ValidationError([{ field: "", message }]);
	const text = await readLimited(c.req.raw, MAX_BODY_BYTES);
	if (text === null) throw refused("The body is too large");
	if (!text) return {};
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		throw refused("Send the body as JSON");
	}
	if (typeof body !== "object" || body === null || Array.isArray(body)) {
		throw refused("Send a JSON object");
	}
	return body;
}

const { list, read, ...changes } = alertOperations;
const route = ({ api }: { api?: ApiRoute }) => [api?.method, `/v1${api?.path}`] as [string, string];

api.on(...route(list), async (c) =>
	c.json(await runAlert(list as AlertOperation, c.get("ctx"), c.req.query()))
);

api.on(...route(read), async (c) => {
	const input = { alertId: c.req.param("alertId") };
	return c.json(await runAlert(read as AlertOperation, c.get("ctx"), input));
});

for (const change of Object.values(changes)) {
	api.on(...route(change), async (c) => {
		const input = { ...(await readBody(c)), alertId: c.req.param("alertId") };
		return c.json(await runAlert(change as AlertOperation, c.get("ctx"), input));
	});
}

api.post("/mcp", mcp);
api.on(["GET", "DELETE"], "/mcp", (c) => {
	c.header("Allow", "POST");
	return c.json({ error: "Method not allowed" }, 405);
});
