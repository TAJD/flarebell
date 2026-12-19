import {
	createExecutionContext,
	env,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import {
	calculateJwkThumbprint,
	decodeProtectedHeader,
	exportJWK,
	exportPKCS8,
	exportSPKI,
	generateKeyPair,
	SignJWT,
} from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { verifyAccessToken } from "../src/ingest/access-token";
import { seedService } from "./helpers";

const TOKEN_PATH = "https://flarebell.test/v1/auth/token";
const REFUSED = { error: "Unauthorized" };

interface Client {
	integrationId: string;
	keyId: string;
	privateKey: CryptoKey;
	service: string;
}

let signingPem: string;
let signingPrivate: CryptoKey;
let signingKid: string;
const publicPems: Record<string, string> = {};
let nextId = 0;
let strangerKey: CryptoKey;

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (sec: number) => vi.setSystemTime(Date.now() + sec * 1000);
const b64 = (value: unknown) => btoa(JSON.stringify(value)).replace(/=+$/, "");
const testEnv = (extra: Partial<Env> = {}) =>
	({ ...env, TOKEN_SIGNING_KEY: signingPem, ...extra }) as Env;

async function createClient({ enabled = 1, org = "default" } = {}): Promise<Client> {
	const id = nextId++;
	const service = `svc-ingest-${id}`;
	const { publicKey, privateKey } = await generateKeyPair("EdDSA");
	const publicPem = await exportSPKI(publicKey);
	const integrationId = `int-${id}`;
	const keyId = `key-${id}`;
	await seedService(service, org);
	await env.DB.batch([
		env.DB.prepare(
			"INSERT INTO integrations (id, org_id, service_id, environment, enabled, created_at, updated_at) VALUES (?, ?, ?, 'production', ?, 1, 1)"
		).bind(integrationId, org, service, enabled),
		env.DB.prepare(
			"INSERT INTO integration_keys (id, org_id, integration_id, public_key, created_at) VALUES (?, ?, ?, ?, 1)"
		).bind(keyId, org, integrationId, publicPem),
	]);
	publicPems[keyId] = publicPem;
	return { integrationId, keyId, privateKey, service };
}

interface AssertionOptions {
	header?: Record<string, unknown>;
	claims?: Record<string, unknown>;
	key?: CryptoKey | Uint8Array;
}

function assertion(client: Client, { header = {}, claims = {}, key }: AssertionOptions = {}) {
	const iat = seconds();
	const payload: Record<string, unknown> = {
		iss: client.integrationId,
		aud: "flarebell",
		iat,
		exp: iat + 300,
		jti: crypto.randomUUID(),
		...claims,
	};
	for (const name of Object.keys(payload)) if (payload[name] === undefined) delete payload[name];
	const headers: Record<string, unknown> = { alg: "EdDSA", kid: client.keyId, ...header };
	for (const name of Object.keys(headers)) if (headers[name] === undefined) delete headers[name];
	return new SignJWT(payload)
		.setProtectedHeader(headers as { alg: string })
		.sign(key ?? client.privateKey);
}

async function post(authorization?: string, e: Env = testEnv()) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(TOKEN_PATH, {
			method: "POST",
			headers: authorization === undefined ? {} : { Authorization: authorization },
		}),
		e,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return res;
}

const exchange = async (jwt: string, e?: Env) => post(`Bearer ${jwt}`, e);

const logged = (spies: ReturnType<typeof spyOnConsole>) =>
	spies.flatMap((spy) => spy.mock.calls.map((args) => args.map(String).join(" "))).join("\n");

function spyOnConsole() {
	return (["log", "info", "warn", "error", "debug"] as const).map((method) =>
		vi.spyOn(console, method).mockImplementation(() => {})
	);
}

beforeAll(async () => {
	const pair = await generateKeyPair("EdDSA", { extractable: true });
	signingPem = await exportPKCS8(pair.privateKey);
	signingPrivate = pair.privateKey;
	const { crv, kty, x } = await exportJWK(pair.publicKey);
	signingKid = await calculateJwkThumbprint({ crv, kty, x });
	strangerKey = (await generateKeyPair("EdDSA")).privateKey;
});
beforeEach(() => {
	vi.useFakeTimers({ toFake: ["Date"] });
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("token exchange", () => {
	it("swaps a valid assertion for a one-hour token without needing Cloudflare Access", async () => {
		const client = await createClient();
		const res = await exchange(await assertion(client));
		expect(res.status).toBe(201);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		const body = (await res.json()) as {
			token: string;
			expires_at: number;
			service: string;
			environment: string;
		};
		expect(body).toEqual({
			token: expect.stringMatching(/^fbt_/),
			expires_at: seconds() + 3600,
			service: client.service,
			environment: "production",
		});
		expect(decodeProtectedHeader(body.token.slice(4))).toEqual({ alg: "EdDSA", kid: signingKid });
		expect(await verifyAccessToken(testEnv(), body.token)).toEqual({
			integrationId: client.integrationId,
			keyId: client.keyId,
			org: "default",
			service: client.service,
			environment: "production",
			issuedAt: seconds(),
			expiresAt: seconds() + 3600,
		});
	});

	it("still protects /admin with Cloudflare Access", async () => {
		const ctx = createExecutionContext();
		const res = await worker.fetch(new Request("https://flarebell.test/admin/teams"), env, ctx);
		await waitOnExecutionContext(ctx);
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual(REFUSED);
	});

	it("accepts assertions at the edges of the allowed lifetime and clock difference", async () => {
		const client = await createClient();
		const now = seconds();
		const edges = [
			{ iat: now, exp: now + 600 },
			{ iat: now + 60, exp: now + 360 },
			{ iat: now - 359, exp: now - 59 },
		];
		for (const claims of edges) {
			expect((await exchange(await assertion(client, { claims }))).status).toBe(201);
		}
		expect(
			(await exchange(await assertion(client, { claims: { jti: "x".repeat(100) } }))).status
		).toBe(201);
	});
});

describe("refusals", () => {
	const hmacKey = (c: Client) => new TextEncoder().encode(publicPems[c.keyId]);

	const cases: [string, (client: Client) => Promise<string | undefined>][] = [
		["no header", async () => undefined],
		["not a bearer header", async () => "Basic abc"],
		["garbage bearer", async () => "Bearer not-a-jwt"],
		["header over 4 KB", async () => `Bearer ${"a".repeat(4100)}`],
		[
			"alg none",
			async (c) =>
				`Bearer ${b64({ alg: "none", kid: c.keyId })}.${b64({ iss: c.integrationId })}.AAAA`,
		],
		[
			"HS256 with the public key text as the secret",
			async (c) => `Bearer ${await assertion(c, { header: { alg: "HS256" }, key: hmacKey(c) })}`,
		],
		[
			"RS256",
			async (c) => {
				const { privateKey } = await generateKeyPair("RS256");
				return `Bearer ${await assertion(c, { header: { alg: "RS256" }, key: privateKey })}`;
			},
		],
		[
			"wrong audience",
			async (c) => `Bearer ${await assertion(c, { claims: { aud: "flarebell-events" } })}`,
		],
		[
			"missing audience",
			async (c) => `Bearer ${await assertion(c, { claims: { aud: undefined } })}`,
		],
		["signed by another key", async (c) => `Bearer ${await assertion(c, { key: strangerKey })}`],
		["unknown kid", async (c) => `Bearer ${await assertion(c, { header: { kid: "nope" } })}`],
		["missing kid", async (c) => `Bearer ${await assertion(c, { header: { kid: undefined } })}`],
		[
			"kid that is not a string",
			async (c) => `Bearer ${await assertion(c, { header: { kid: 7 } })}`,
		],
		[
			"unknown integration",
			async (c) => `Bearer ${await assertion(c, { claims: { iss: `${c.integrationId}-x` } })}`,
		],
		[
			"iss that is not a string",
			async (c) => `Bearer ${await assertion(c, { claims: { iss: 7 } })}`,
		],
		[
			"kid of another integration",
			async (c) => {
				const other = await createClient();
				return `Bearer ${await assertion(c, { header: { kid: other.keyId }, key: other.privateKey })}`;
			},
		],
		[
			"expired beyond the tolerance",
			async (c) => {
				const now = seconds();
				return `Bearer ${await assertion(c, { claims: { iat: now - 400, exp: now - 61 } })}`;
			},
		],
		[
			"lifetime of 601 seconds",
			async (c) => {
				const now = seconds();
				return `Bearer ${await assertion(c, { claims: { iat: now, exp: now + 601 } })}`;
			},
		],
		[
			"lifetime of zero",
			async (c) => {
				const now = seconds();
				return `Bearer ${await assertion(c, { claims: { iat: now, exp: now } })}`;
			},
		],
		[
			"iat 61 seconds in the future",
			async (c) => {
				const now = seconds();
				return `Bearer ${await assertion(c, { claims: { iat: now + 61, exp: now + 361 } })}`;
			},
		],
		["missing jti", async (c) => `Bearer ${await assertion(c, { claims: { jti: undefined } })}`],
		["empty jti", async (c) => `Bearer ${await assertion(c, { claims: { jti: "" } })}`],
		[
			"jti that is not a string",
			async (c) => `Bearer ${await assertion(c, { claims: { jti: 5 } })}`,
		],
		[
			"jti over 100 characters",
			async (c) => `Bearer ${await assertion(c, { claims: { jti: "x".repeat(101) } })}`,
		],
		["missing iat", async (c) => `Bearer ${await assertion(c, { claims: { iat: undefined } })}`],
		[
			"a disabled integration",
			async (c) => {
				await env.DB.prepare("UPDATE integrations SET enabled = 0 WHERE id = ?")
					.bind(c.integrationId)
					.run();
				return `Bearer ${await assertion(c)}`;
			},
		],
		[
			"a removed key",
			async (c) => {
				await env.DB.prepare("DELETE FROM integration_keys WHERE id = ?").bind(c.keyId).run();
				return `Bearer ${await assertion(c)}`;
			},
		],
		[
			"an integration of another org",
			async () => {
				const c = await createClient({ org: "other" });
				return `Bearer ${await assertion(c)}`;
			},
		],
		[
			"an access token presented as an assertion",
			async (c) => {
				const res = await exchange(await assertion(c));
				return `Bearer ${((await res.json()) as { token: string }).token}`;
			},
		],
	];

	it.each(cases)("refuses %s", async (_name, build) => {
		const client = await createClient();
		const res = await post(await build(client));
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual(REFUSED);
	});

	it("gives every refusal the same status, body and headers", async () => {
		const seen = new Set<string>();
		for (const [, build] of cases) {
			const res = await post(await build(await createClient()));
			seen.add(
				JSON.stringify([
					res.status,
					await res.text(),
					res.headers.get("Content-Type"),
					res.headers.get("Cache-Control"),
				])
			);
		}
		expect(seen.size).toBe(1);
	});

	it("does not use up the jti of a refused assertion", async () => {
		const client = await createClient();
		const jti = "reused-after-refusal";
		expect(
			(await exchange(await assertion(client, { claims: { jti }, key: strangerKey }))).status
		).toBe(401);
		const now = seconds();
		const tooLong = { jti, iat: now, exp: now + 601 };
		expect((await exchange(await assertion(client, { claims: tooLong }))).status).toBe(401);
		expect((await exchange(await assertion(client, { claims: { jti } }))).status).toBe(201);
	});
});

describe("replay protection", () => {
	it("refuses a reused jti", async () => {
		const client = await createClient();
		const jwt = await assertion(client);
		expect((await exchange(jwt)).status).toBe(201);
		const replay = await exchange(jwt);
		expect(replay.status).toBe(401);
		expect(await replay.json()).toEqual(REFUSED);
	});

	it("gives exactly one token to parallel requests with the same jti", async () => {
		const client = await createClient();
		const jwt = await assertion(client);
		const results = await Promise.all(Array.from({ length: 5 }, () => exchange(jwt)));
		expect(results.map((r) => r.status).sort()).toEqual([201, 401, 401, 401, 401]);
	});

	it("lets two integrations use the same jti", async () => {
		const [a, b] = [await createClient(), await createClient()];
		const claims = { jti: "shared-jti" };
		expect((await exchange(await assertion(a, { claims }))).status).toBe(201);
		expect((await exchange(await assertion(b, { claims }))).status).toBe(201);
	});

	it("forgets a jti once the assertion could no longer be accepted", async () => {
		const stub = env.TOKEN_REPLAY.getByName("default:forgetting");
		const expiresAt = seconds() + 300;
		expect(await stub.claim("old", expiresAt)).toBe(true);
		expect(await stub.claim("old", expiresAt)).toBe(false);
		advance(300 + 60);
		expect(await stub.claim("old", expiresAt)).toBe(false);
		advance(1);
		expect(await stub.claim("fresh", seconds() + 300)).toBe(true);
		const rows = await runInDurableObject(stub, (_, state) =>
			state.storage.sql.exec("SELECT jti FROM seen").toArray()
		);
		expect(rows).toEqual([{ jti: "fresh" }]);
		expect(await stub.claim("old", expiresAt)).toBe(true);
	});
});

describe("signing key", () => {
	it.each([
		["missing", undefined],
		["unusable", "not a key"],
	])(
		"gives 503 and logs when the secret is %s, without using up the jti",
		async (_name, secret) => {
			const client = await createClient();
			const jwt = await assertion(client);
			const spies = spyOnConsole();
			const res = await exchange(jwt, testEnv({ TOKEN_SIGNING_KEY: secret }));
			expect(res.status).toBe(503);
			expect(await res.json()).toEqual({ error: "Service unavailable" });
			expect(logged(spies)).toContain("token_signing_key_unusable");
			expect((await exchange(jwt)).status).toBe(201);
		}
	);
});

describe("infrastructure failures", () => {
	it("surfaces a database failure as a 5xx, not a 401", async () => {
		const client = await createClient();
		const broken = testEnv({
			DB: {
				prepare: () => ({ bind: () => ({ first: () => Promise.reject(new Error("d1 down")) }) }),
			} as unknown as D1Database,
		});
		spyOnConsole();
		expect((await exchange(await assertion(client), broken)).status).toBe(500);
	});

	it("surfaces a replay object failure as a 5xx, not a 401", async () => {
		const client = await createClient();
		const broken = testEnv({
			TOKEN_REPLAY: {
				getByName: () => ({ claim: () => Promise.reject(new Error("do down")) }),
			} as unknown as Env["TOKEN_REPLAY"],
		});
		spyOnConsole();
		expect((await exchange(await assertion(client), broken)).status).toBe(500);
	});
});

describe("logging", () => {
	it("logs a reason and the integration id, and nothing secret", async () => {
		const client = await createClient();
		const spies = spyOnConsole();
		const good = await assertion(client);
		const bad = await assertion(client, { key: strangerKey });
		const unknown = await assertion(client, { header: { kid: "nope" } });
		const okRes = await exchange(good);
		const { token } = (await okRes.json()) as { token: string };
		await exchange(good);
		await exchange(bad);
		await exchange(unknown);
		await exchange(token);

		const output = logged(spies);
		expect(output).toContain("replayed");
		expect(output).toContain("ERR_JWS_SIGNATURE_VERIFICATION_FAILED");
		expect(output).toContain("unknown_key");
		expect(output).toContain(client.integrationId);
		const signaturePart = (jwt: string) => jwt.split(".")[2];
		const secrets = [
			good,
			bad,
			unknown,
			token,
			token.slice(4),
			signaturePart(good),
			signaturePart(token),
			signingPem,
			signingPem.split("\n")[1],
			publicPems[client.keyId],
			publicPems[client.keyId].split("\n")[1],
		];
		for (const secret of secrets) expect(output).not.toContain(secret);
	});
});

describe("last heard from", () => {
	const heardAt = async (client: Client) =>
		(
			await env.DB.prepare("SELECT last_heard_at AS at FROM services WHERE id = ?")
				.bind(client.service)
				.first<{ at: number | null }>()
		)?.at;

	it("notes the time when an integration is given a token, without holding up the response", async () => {
		const client = await createClient();
		const ctx = createExecutionContext();
		const waitUntil = vi.spyOn(ctx, "waitUntil");
		const res = await worker.fetch(
			new Request(TOKEN_PATH, {
				method: "POST",
				headers: { Authorization: `Bearer ${await assertion(client)}` },
			}),
			testEnv(),
			ctx
		);
		expect(res.status).toBe(201);
		expect(waitUntil).toHaveBeenCalledTimes(1);
		await waitOnExecutionContext(ctx);
		expect(await heardAt(client)).toBe(seconds());
		const row = await env.DB.prepare("SELECT updated_at FROM services WHERE id = ?")
			.bind(client.service)
			.first();
		expect(row).toEqual({ updated_at: 1 });
	});

	it("writes again only when the stored time is more than 5 minutes old", async () => {
		const client = await createClient();
		await exchange(await assertion(client));
		const first = seconds();
		advance(300);
		await exchange(await assertion(client));
		expect(await heardAt(client)).toBe(first);
		advance(1);
		await exchange(await assertion(client));
		expect(await heardAt(client)).toBe(first + 301);
	});

	it("doesn't note a refused request", async () => {
		const client = await createClient();
		const res = await exchange(await assertion(client, { claims: { aud: "elsewhere" } }));
		expect(res.status).toBe(401);
		expect(await heardAt(client)).toBeNull();
	});

	it("logs and still gives the token when noting the time fails", async () => {
		const logged = vi.spyOn(console, "error").mockImplementation(() => {});
		const client = await createClient();
		const DB = new Proxy(env.DB, {
			get(target, prop) {
				if (prop === "prepare") {
					return (sql: string) => {
						if (/UPDATE services/.test(sql)) throw new Error("D1 is down");
						return target.prepare(sql);
					};
				}
				const value = Reflect.get(target, prop);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});
		const res = await exchange(await assertion(client), testEnv({ DB }));
		expect(res.status).toBe(201);
		expect(await res.json()).toMatchObject({ token: expect.stringMatching(/^fbt_/) });
		expect(logged).toHaveBeenCalledWith(
			"recording when an app was last heard from failed",
			expect.anything()
		);
		expect(await heardAt(client)).toBeNull();
	});
});

describe("verifyAccessToken", () => {
	const issue = async () => {
		const client = await createClient();
		const res = await exchange(await assertion(client));
		return ((await res.json()) as { token: string }).token;
	};

	const forge = (
		claims: Record<string, unknown>,
		header: Record<string, unknown> = {},
		key = signingPrivate
	) => {
		const iat = seconds();
		return new SignJWT({
			key: "k",
			org: "default",
			service: "s",
			environment: "production",
			...claims,
		})
			.setProtectedHeader({ alg: "EdDSA", kid: signingKid, ...header })
			.setIssuer("flarebell")
			.setAudience("flarebell-events")
			.setSubject("int")
			.setIssuedAt(iat)
			.setExpirationTime(iat + 3600)
			.sign(key)
			.then((jwt) => `fbt_${jwt}`);
	};

	it("accepts a valid token and ignores nothing about its lifetime", async () => {
		const token = await issue();
		expect(await verifyAccessToken(testEnv(), token)).not.toBeNull();
		advance(3599);
		expect(await verifyAccessToken(testEnv(), token)).not.toBeNull();
		advance(1);
		expect(await verifyAccessToken(testEnv(), token)).toBeNull();
	});

	it("rejects a tampered token", async () => {
		const token = await issue();
		const [header, payload, signature] = token.slice(4).split(".");
		const claims = JSON.parse(atob(payload.replace(/-/g, "+").replace(/_/g, "/")));
		const forged = `fbt_${header}.${b64({ ...claims, service: "other" })}.${signature}`;
		expect(await verifyAccessToken(testEnv(), forged)).toBeNull();
	});

	it("rejects a token signed by another key, even with our kid", async () => {
		expect(await verifyAccessToken(testEnv(), await forge({}, {}, strangerKey))).toBeNull();
	});

	it("rejects a token once the signing key has been replaced", async () => {
		const token = await issue();
		const replaced = await generateKeyPair("EdDSA", { extractable: true });
		const other = testEnv({ TOKEN_SIGNING_KEY: await exportPKCS8(replaced.privateKey) });
		expect(await verifyAccessToken(other, token)).toBeNull();
	});

	it("rejects a token with another kid, without the prefix, or with the wrong audience", async () => {
		const token = await issue();
		expect(await verifyAccessToken(testEnv(), await forge({}, { kid: "other" }))).toBeNull();
		expect(await verifyAccessToken(testEnv(), token.slice(4))).toBeNull();
		const wrongAudience = await new SignJWT({})
			.setProtectedHeader({ alg: "EdDSA", kid: signingKid })
			.setIssuer("flarebell")
			.setAudience("flarebell")
			.setSubject("int")
			.setIssuedAt()
			.setExpirationTime("1h")
			.sign(signingPrivate);
		expect(await verifyAccessToken(testEnv(), `fbt_${wrongAudience}`)).toBeNull();
	});

	it("rejects a client assertion presented as an access token", async () => {
		const client = await createClient();
		const jwt = await assertion(client);
		expect(await verifyAccessToken(testEnv(), jwt)).toBeNull();
		expect(await verifyAccessToken(testEnv(), `fbt_${jwt}`)).toBeNull();
	});

	it("rejects tokens missing a claim", async () => {
		expect(await verifyAccessToken(testEnv(), await forge({}))).not.toBeNull();
		for (const claim of ["key", "org", "service", "environment"]) {
			expect(await verifyAccessToken(testEnv(), await forge({ [claim]: undefined }))).toBeNull();
		}
	});

	it("rejects everything when there is no signing key", async () => {
		const token = await issue();
		expect(await verifyAccessToken(testEnv({ TOKEN_SIGNING_KEY: undefined }), token)).toBeNull();
	});
});
