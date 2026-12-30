import type { MiddlewareHandler } from "hono";
import { createRemoteJWKSet, errors, jwtVerify } from "jose";
import type { Env } from "../env";
import type { Status } from "../services/status";
import { isDemo } from "./demo";

export type AdminEnv = { Bindings: Env; Variables: { actor: string; status?: Status } };

const keySets = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

function accessKeys(issuer: string) {
	const keys = keySets.get(issuer) ?? createRemoteJWKSet(new URL("/cdn-cgi/access/certs", issuer));
	keySets.set(issuer, keys);
	return keys;
}

function keysUnavailable(err: unknown): boolean {
	return (
		!(err instanceof errors.JOSEError) ||
		err.code === "ERR_JOSE_GENERIC" ||
		err.code === "ERR_JWKS_TIMEOUT"
	);
}

export const requireAccess: MiddlewareHandler<AdminEnv> = async (c, next) => {
	if (isDemo(c.env)) {
		c.set("actor", "visitor");
		return next();
	}
	const { ACCESS_TEAM_DOMAIN, ACCESS_AUD } = c.env;
	if (!ACCESS_TEAM_DOMAIN || !ACCESS_AUD) {
		return c.json({ error: "Cloudflare Access is not configured" }, 503);
	}
	const token = c.req.header("Cf-Access-Jwt-Assertion");
	if (!token) return c.json({ error: "Unauthorized" }, 401);

	const issuer = `https://${ACCESS_TEAM_DOMAIN}`;
	let actor: string | undefined;
	try {
		const { payload } = await jwtVerify(token, accessKeys(issuer), {
			issuer,
			audience: ACCESS_AUD,
			algorithms: ["RS256"],
			requiredClaims: ["exp"],
		});
		if (typeof payload.email === "string" && payload.email) actor = payload.email;
		else if (typeof payload.common_name === "string" && payload.common_name) {
			actor = `service-token:${payload.common_name}`;
		}
	} catch (err) {
		if (keysUnavailable(err)) {
			console.error("Access keys unavailable", { err: String(err) });
			return c.json({ error: "Could not verify the Access token. Try again." }, 503);
		}
	}
	if (!actor) return c.json({ error: "Unauthorized" }, 401);
	c.set("actor", actor);
	await next();
};
