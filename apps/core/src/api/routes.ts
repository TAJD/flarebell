// The API for tools and agents. It takes a key only, so no cookie or Access token counts here.

import { type Context, Hono } from "hono";
import {
	ApiListQuery,
	type ApiRoute,
	alertOperations,
	listInput,
	type Operation,
	runOperation,
} from "../admin/operations";
import { DEFAULT_ORG_ID } from "../db/schema";
import type { Env } from "../env";
import { readLimited } from "../ingest/body";
import { findKey, KEY_SHAPE, markKeyUsed } from "../services/api-keys";
import { keyActor, type ServiceCtx } from "../services/context";
import { ConflictError, ValidationError } from "../services/errors";
import { alertAnswer, listAnswer } from "./format";

type ApiEnv = { Bindings: Env; Variables: { ctx: ServiceCtx } };

const RATE_LIMIT_PERIOD_SEC = 60;
const MAX_BODY_BYTES = 16 * 1024;

type Change = Operation<never, unknown>;

export const api = new Hono<ApiEnv>();

function refuse(c: Context<ApiEnv>, reason: string, keyId?: string) {
	console.warn(JSON.stringify({ event: "api_key_refused", reason, keyId }));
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

const read = (ctx: ServiceCtx, alertId: string) =>
	runOperation(alertOperations.read, ctx, { alertId });

const { list, read: one, ...changes } = alertOperations;
const route = ({ api }: { api?: ApiRoute }) => [api?.method, `/v1${api?.path}`] as [string, string];

api.on(...route(list), async (c) => {
	const query = ApiListQuery.safeParse(c.req.query());
	if (!query.success) throw ValidationError.fromZod(query.error);
	const input = listInput(query.data);
	const listed = await runOperation(list, c.get("ctx"), input);
	return c.json(listAnswer(listed, input.tab, c.env));
});

api.on(...route(one), async (c) => {
	const found = await read(c.get("ctx"), c.req.param("alertId") as string);
	return c.json(alertAnswer(found, c.env));
});

for (const change of Object.values(changes)) {
	api.on(...route(change), async (c) => {
		const ctx = c.get("ctx");
		const alertId = c.req.param("alertId") as string;
		const input = { ...(await readBody(c)), alertId };
		const changed: unknown = await runOperation(change as Change, ctx, input as never);
		// So that two callers can't both believe they took the alert.
		if (changed === false) {
			throw new ConflictError("Nothing changed: the alert is already like that, or can't be.");
		}
		return c.json(alertAnswer(await read(ctx, alertId), c.env));
	});
}
