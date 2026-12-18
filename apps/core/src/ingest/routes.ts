import { Hono } from "hono";
import { DEFAULT_ORG_ID } from "../db/schema";
import type { Env } from "../env";
import { signAccessToken, signingKey } from "./access-token";
import { checkAssertion } from "./assertion";

export const ingest = new Hono<{ Bindings: Env }>();

const log = (reason: string, integrationId?: string) =>
	console.warn(JSON.stringify({ event: "token_refused", reason, integrationId }));

ingest.post("/auth/token", async (c) => {
	c.header("Cache-Control", "no-store");
	const key = await signingKey(c.env.TOKEN_SIGNING_KEY);
	if (!key) {
		console.error(JSON.stringify({ event: "token_signing_key_unusable" }));
		return c.json({ error: "Service unavailable" }, 503);
	}

	const checked = await checkAssertion(c.env, c.req.header("Authorization"));
	if (!checked.ok) {
		log(checked.reason, checked.integrationId);
		return c.json({ error: "Unauthorized" }, 401);
	}
	const { integrationId, keyId, jti, expiresAt, service, environment } = checked.assertion;

	const fresh = await c.env.TOKEN_REPLAY.getByName(`${DEFAULT_ORG_ID}:${integrationId}`).claim(
		jti,
		expiresAt
	);
	if (!fresh) {
		log("replayed", integrationId);
		return c.json({ error: "Unauthorized" }, 401);
	}

	const signed = await signAccessToken(
		key,
		{ integrationId, keyId, org: DEFAULT_ORG_ID, service, environment },
		Math.floor(Date.now() / 1000)
	);
	return c.json({ token: signed.token, expires_at: signed.expiresAt, service, environment }, 201);
});
