import type { ErrorEvent } from "@flarebell/shared";
import { Hono } from "hono";
import { recordEvents } from "../consumer";
import { DEFAULT_ORG_ID } from "../db/schema";
import type { Env } from "../env";
import type { QueuedEvent } from "../incident-types";
import { prepareEvents } from "../intake";
import { markHeard } from "../services/activity";
import { type Issue, validateEvent } from "../validate-event";
import { signAccessToken, signingKey, verifyAccessToken } from "./access-token";
import { checkAssertion } from "./assertion";
import { readLimited } from "./body";
import { cachedIntegrationState, type IntegrationState, loadIntegrationState } from "./state";

export const ingest = new Hono<{ Bindings: Env }>();

const MAX_EVENTS = 100;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_AUTHORIZATION_LENGTH = 4096;
const RATE_LIMIT_PERIOD_SEC = 60;
const TOKEN_BEARER = /^Bearer (fbt_[A-Za-z0-9_.-]+)$/;

const log = (reason: string, integrationId?: string) =>
	console.warn(JSON.stringify({ event: "token_refused", reason, integrationId }));

const isObject = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

function refusal(state: IntegrationState | null, keyId: string): string | undefined {
	if (!state) return "integration_gone";
	if (!state.enabled) return "integration_disabled";
	if (!state.keyIds.includes(keyId)) return "key_removed";
}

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
	const { integrationId, keyId, jti, expiresAt, serviceId, service, environment } =
		checked.assertion;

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
	c.executionCtx.waitUntil(markHeard(c.env, DEFAULT_ORG_ID, serviceId));
	return c.json({ token: signed.token, expires_at: signed.expiresAt, service, environment }, 201);
});

ingest.post("/events", async (c) => {
	c.header("Cache-Control", "no-store");
	if (!(await signingKey(c.env.TOKEN_SIGNING_KEY))) {
		console.error(JSON.stringify({ event: "token_signing_key_unusable" }));
		return c.json({ error: "Service unavailable" }, 503);
	}

	const authorization = c.req.header("Authorization") ?? "";
	const token =
		authorization.length <= MAX_AUTHORIZATION_LENGTH && TOKEN_BEARER.exec(authorization)?.[1];
	const claims = token ? await verifyAccessToken(c.env, token) : null;
	if (!claims) {
		log("invalid_token");
		return c.json({ error: "Unauthorized" }, 401);
	}
	const { integrationId, keyId, org } = claims;

	let state = await cachedIntegrationState(c.env, org, integrationId);
	if (refusal(state, keyId)) state = await loadIntegrationState(c.env, org, integrationId);
	const reason = refusal(state, keyId);
	if (reason || !state) {
		log(reason ?? "integration_gone", integrationId);
		return c.json({ error: "Unauthorized" }, 401);
	}

	if (c.req.header("Content-Type")?.split(";")[0].trim().toLowerCase() !== "application/json") {
		return c.json({ error: "Send the events as application/json" }, 415);
	}
	const text = await readLimited(c.req.raw, MAX_BODY_BYTES);
	if (text === null) return c.json({ error: "Send at most 256 KB per request" }, 413);
	let body: unknown;
	try {
		body = JSON.parse(text);
	} catch {
		return c.json({ error: 'Send {"events": [...]} as JSON' }, 400);
	}
	const events = isObject(body) ? body.events : undefined;
	if (!Array.isArray(events) || events.length === 0 || events.length > MAX_EVENTS) {
		return c.json({ error: `Send "events" as a list of 1 to ${MAX_EVENTS} events` }, 400);
	}

	try {
		const { success } = await c.env.INGEST_LIMIT.limit({
			key: `${org}:${integrationId}`,
			delta: events.length,
		});
		if (!success) {
			c.header("Retry-After", String(RATE_LIMIT_PERIOD_SEC));
			return c.json({ error: "Too many events. Retry later." }, 429);
		}
	} catch (err) {
		console.error("ingest rate limiter failed, letting events through", { err: String(err) });
	}

	const { serviceName, environment } = state;
	const valid: ErrorEvent[] = [];
	const rejected: { index: number; issues: Issue[] }[] = [];
	events.forEach((input, index) => {
		const { event, issues } = validateEvent({
			...(isObject(input) ? input : {}),
			service: serviceName,
			environment,
		});
		if (event) valid.push(event);
		else rejected.push({ index, issues });
	});
	if (rejected.length) console.warn("rejected invalid events", { rejected });

	const recorded = await deliver(c.env, await prepareEvents(c.env, valid));
	if (valid.length > 0 && recorded === 0) return c.json({ error: "Service unavailable" }, 503);
	if (recorded < valid.length) {
		console.error("dropped events that could not be recorded", { count: valid.length - recorded });
	}
	return c.json({ accepted: recorded, dropped: events.length - recorded }, 202);
});

async function deliver(env: Env, events: QueuedEvent[]): Promise<number> {
	if (events.length === 0) return 0;
	try {
		await env.ERROR_EVENTS.sendBatch(events.map((body) => ({ body })));
		return events.length;
	} catch (err) {
		console.warn("error-events queue unavailable, recording directly", { err: String(err) });
		return (await recordEvents(env, events)).filter(Boolean).length;
	}
}
