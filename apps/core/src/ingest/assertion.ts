import { decodeJwt, decodeProtectedHeader, errors, importSPKI, jwtVerify } from "jose";
import { DEFAULT_ORG_ID } from "../db/schema";
import type { Env } from "../env";
import { CLOCK_TOLERANCE_SEC } from "./replay";

const MAX_HEADER_BYTES = 4096;
const MAX_LIFETIME_SEC = 600;
const MAX_JTI_LENGTH = 100;
export const ASSERTION_AUDIENCE = "flarebell";

const BEARER = /^Bearer ([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/;

interface KeyRow {
	public_key: string;
	service_id: string;
	service_name: string;
	environment: string;
}

export interface Assertion {
	integrationId: string;
	keyId: string;
	jti: string;
	expiresAt: number;
	serviceId: string;
	service: string;
	environment: string;
}

export type AssertionResult =
	{ ok: true; assertion: Assertion } | { ok: false; reason: string; integrationId?: string };

const refuse = (reason: string, integrationId?: string): AssertionResult => ({
	ok: false,
	reason,
	integrationId,
});

export async function checkAssertion(
	env: Env,
	authorization: string | undefined
): Promise<AssertionResult> {
	if (!authorization) return refuse("no_bearer");
	if (authorization.length > MAX_HEADER_BYTES) return refuse("header_too_large");
	const token = BEARER.exec(authorization)?.[1];
	if (!token) return refuse("malformed");

	let kid: unknown;
	let iss: unknown;
	try {
		const header = decodeProtectedHeader(token);
		if (header.alg !== "EdDSA") return refuse("bad_alg");
		kid = header.kid;
		iss = decodeJwt(token).iss;
	} catch {
		return refuse("malformed");
	}
	if (typeof kid !== "string" || typeof iss !== "string") return refuse("malformed");

	const row = await env.DB.prepare(
		`SELECT k.public_key, s.id AS service_id, s.name AS service_name, i.environment
		FROM integration_keys k
			JOIN integrations i ON i.org_id = k.org_id AND i.id = k.integration_id
			JOIN services s ON s.org_id = i.org_id AND s.id = i.service_id
		WHERE k.org_id = ?1 AND k.id = ?2 AND i.id = ?3 AND i.enabled = 1`
	)
		.bind(DEFAULT_ORG_ID, kid, iss)
		.first<KeyRow>();
	if (!row) return refuse("unknown_key");

	let payload: Awaited<ReturnType<typeof jwtVerify>>["payload"];
	try {
		({ payload } = await jwtVerify(token, await importSPKI(row.public_key, "EdDSA"), {
			algorithms: ["EdDSA"],
			audience: ASSERTION_AUDIENCE,
			clockTolerance: CLOCK_TOLERANCE_SEC,
			requiredClaims: ["iss", "aud", "iat", "exp", "jti"],
		}));
	} catch (err) {
		return refuse(err instanceof errors.JOSEError ? err.code : "invalid", iss);
	}

	const { iat, exp, jti } = payload;
	if (typeof iat !== "number" || typeof exp !== "number") return refuse("bad_claims", iss);
	if (exp - iat <= 0 || exp - iat > MAX_LIFETIME_SEC) return refuse("bad_lifetime", iss);
	if (iat > Math.floor(Date.now() / 1000) + CLOCK_TOLERANCE_SEC) return refuse("iat_future", iss);
	if (typeof jti !== "string" || jti.length < 1 || jti.length > MAX_JTI_LENGTH) {
		return refuse("bad_jti", iss);
	}
	return {
		ok: true,
		assertion: {
			integrationId: iss,
			keyId: kid,
			jti,
			expiresAt: exp,
			serviceId: row.service_id,
			service: row.service_name,
			environment: row.environment,
		},
	};
}
