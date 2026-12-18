import {
	calculateJwkThumbprint,
	exportJWK,
	importJWK,
	importPKCS8,
	type JWK,
	jwtVerify,
	SignJWT,
} from "jose";
import type { Env } from "../env";

export const TOKEN_PREFIX = "fbt_";
export const TOKEN_TTL_SEC = 3600;
export const TOKEN_ISSUER = "flarebell";
export const TOKEN_AUDIENCE = "flarebell-events";

export interface AccessClaims {
	integrationId: string;
	keyId: string;
	org: string;
	service: string;
	environment: string;
	issuedAt: number;
	expiresAt: number;
}

export interface SigningKey {
	kid: string;
	privateKey: CryptoKey;
	publicKey: CryptoKey;
}

let cached: { pem: string; key: SigningKey } | undefined;

export async function signingKey(pem: string | undefined): Promise<SigningKey | null> {
	if (!pem) return null;
	if (cached?.pem === pem) return cached.key;
	try {
		const privateKey = await importPKCS8(pem, "EdDSA", { extractable: true });
		const { crv, kty, x } = await exportJWK(privateKey);
		const publicJwk: JWK = { crv, kty, x };
		const key = {
			kid: await calculateJwkThumbprint(publicJwk),
			privateKey,
			publicKey: (await importJWK(publicJwk, "EdDSA")) as CryptoKey,
		};
		cached = { pem, key };
		return key;
	} catch {
		return null;
	}
}

export interface TokenSubject {
	integrationId: string;
	keyId: string;
	org: string;
	service: string;
	environment: string;
}

export async function signAccessToken(
	key: SigningKey,
	subject: TokenSubject,
	issuedAt: number
): Promise<{ token: string; expiresAt: number }> {
	const expiresAt = issuedAt + TOKEN_TTL_SEC;
	const jwt = await new SignJWT({
		key: subject.keyId,
		org: subject.org,
		service: subject.service,
		environment: subject.environment,
	})
		.setProtectedHeader({ alg: "EdDSA", kid: key.kid })
		.setIssuer(TOKEN_ISSUER)
		.setAudience(TOKEN_AUDIENCE)
		.setSubject(subject.integrationId)
		.setIssuedAt(issuedAt)
		.setExpirationTime(expiresAt)
		.sign(key.privateKey);
	return { token: `${TOKEN_PREFIX}${jwt}`, expiresAt };
}

export async function verifyAccessToken(
	env: Pick<Env, "TOKEN_SIGNING_KEY">,
	token: string
): Promise<AccessClaims | null> {
	if (!token.startsWith(TOKEN_PREFIX)) return null;
	const key = await signingKey(env.TOKEN_SIGNING_KEY);
	if (!key) return null;
	try {
		const { payload, protectedHeader } = await jwtVerify(
			token.slice(TOKEN_PREFIX.length),
			key.publicKey,
			{
				algorithms: ["EdDSA"],
				issuer: TOKEN_ISSUER,
				audience: TOKEN_AUDIENCE,
				requiredClaims: ["sub", "iat", "exp"],
			}
		);
		const { sub, iat, exp, key: keyId, org, service, environment } = payload;
		if (
			protectedHeader.kid !== key.kid ||
			typeof sub !== "string" ||
			typeof iat !== "number" ||
			typeof exp !== "number" ||
			typeof keyId !== "string" ||
			typeof org !== "string" ||
			typeof service !== "string" ||
			typeof environment !== "string"
		) {
			return null;
		}
		return { integrationId: sub, keyId, org, service, environment, issuedAt: iat, expiresAt: exp };
	} catch {
		return null;
	}
}
