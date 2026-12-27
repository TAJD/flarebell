import { ErrorEventSchema, scrub } from "@flarebell/shared";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlarebell } from "../client";
import { flarebell } from "../hono";

// Joined so that secret scanning doesn't take the made-up tokens for real ones.
const token = (prefix: string, rest = "Abc123Def456Ghi789Jkl012") => `${prefix}${rest}`;
const JWT = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiJub2JvZHkifQ", "c2lnbmF0dXJl"].join(".");

const REMOVED: [string, string][] = [
	["card 4111111111111111 declined", "card [card] declined"],
	["card 4111 1111 1111 1111.", "card [card]."],
	["card=5555-5555-5555-4444, retry", "card=[card], retry"],
	["amex 3782 822463 10005", "amex [card]"],
	["item 12 4111 1111 1111 1111 44 times", "item 12 [card] 44 times"],
	["short 4222222222222 long 6200000000000000000", "short [card] long [card]"],
	["refused 10.0.0.1:5432", "refused [ip]:5432"],
	["from 192.168.1.255.", "from [ip]."],
	["GET http://10.1.2.3/health", "GET http://[ip]/health"],
	["no route for /peers/10.1.2.3", "no route for /peers/[ip]"],
	["peer 2001:0db8:85a3:0000:0000:8a2e:0370:7334 gone", "peer [ip] gone"],
	["peer 2001:db8::8a2e:370:7334: refused", "peer [ip]: refused"],
	["listen [::1]:8787", "listen [[ip]]:8787"],
	["mapped ::ffff:10.0.0.1", "mapped ::ffff:[ip]"],
	[`bad session ${JWT}`, "bad session [token]"],
	[`token_${JWT}!`, "token_[token]!"],
	["Authorization: Bearer abc123def456", "Authorization: Bearer [token]"],
	["sent bearer AbCdEfGhIjKlMnOpQrStUvWx==", "sent bearer [token]"],
	...["ghp_", "gho_", "ghs_", "npm_", "github_pat_", "whsec_", "glpat-", "sk-"].map(
		(prefix): [string, string] => [`key ${token(prefix)} refused`, "key [token] refused"]
	),
	[`key=${token("sk_", "live_Abc123Def456")}`, "key=[token]"],
	[`key=${token("rk_", "test_Abc123Def456")}`, "key=[token]"],
	[`slack ${token("xoxb-", "12345-67890-AbCdEf")}`, "slack [token]"],
	[`aws ${token("AKIA", "IOSFODNN7EXAMPLE")} denied`, "aws [token] denied"],
	[`flarebell ${token("fbt_", "abcdefghij.klmnopqrstuv")}`, "flarebell [token]"],
	[
		'Key (email)=(Jane Example) already exists in table "users".',
		'Key (email)=([value]) already exists in table "users".',
	],
	["Key (user_id, note)=(42, a (b) c) is taken", "Key (user_id, note)=([value]) is taken"],
	["Key (lower(email))=(jane)\nat line 2", "Key (lower(email))=([value])\nat line 2"],
	["Key (name)=(Jane Exam", "Key (name)=([value]"],
];

const KEPT = [
	"Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36",
	"release v1.2.3.4 of 1.2.3.4.5",
	"version 1.2.3 and 300.1.1.1",
	"at 12:34:56 and 12:34:56:789",
	"at load (src/file.ts:12:5)",
	"Foo::Bar, std::f64::MAX and core::ops::function",
	"select '1'::int4, $1::date",
	"a mac 00:1a:2b:3c:4d:5e and :::3000",
	"on 2026-12-27T12:34:56.789Z and 2026-12-27",
	"order 4111111111111112 and 1234 5678 9012 3456",
	"since 1798366092000 ms, ref 1000000000008",
	"total 0.4111111111111111 or 4111111111111111.5",
	"id ab4111111111111111 and 4111111111111111px",
	"run 55554111111111111111111 and 411111111111",
	"row 3f2504e0-4f89-41d3-9a0c-0305e82c3301",
	"Bearer token is missing, Bearer authentication failed",
	"skipped task-runner-for-the-nightly-report-job and eyJ alone.eyJ",
	"Key columns (email) are required",
];

type Field = "message" | "stack";
type Sent = { error: Record<Field, string> };

const thrown = (text: string, field: Field) =>
	Object.assign(new Error(field === "message" ? text : "m"), field === "stack" && { stack: text });

async function viaHono(text: string, field: Field = "message"): Promise<string> {
	const sent: Sent[] = [];
	const pending: Promise<unknown>[] = [];
	const app = new Hono();
	app.use(flarebell({ service: "api" }));
	app.get("/", () => {
		throw thrown(text, field);
	});
	const env = { FLAREBELL: { report: async (event: never) => void sent.push(event) } };
	const ctx = { waitUntil: (p: Promise<unknown>) => void pending.push(p), props: {} };
	await app.request("/", {}, env, ctx as never);
	await Promise.all(pending);
	return sent[0].error[field];
}

async function viaClient(text: string, field: Field = "message"): Promise<string> {
	const sent: Sent[] = [];
	vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
		if (url.endsWith("/v1/auth/token")) {
			return new Response(JSON.stringify({ token: "t" }), { status: 201 });
		}
		sent.push(...JSON.parse(String(init.body)).events);
		return new Response("{}", { status: 202 });
	});
	const client = createFlarebell({
		url: "https://flarebell.example.com",
		integrationId: "i",
		keyId: "k",
		privateKey: "AAAA",
	});
	client.report(thrown(text, field), { method: "GET" });
	await client.flush();
	return sent[0].error[field];
}

beforeEach(() => {
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey);
	vi.spyOn(crypto.subtle, "sign").mockResolvedValue(new ArrayBuffer(64));
});
afterEach(() => {
	vi.unstubAllGlobals();
	vi.restoreAllMocks();
});

async function shared(text: string, field: Field = "message"): Promise<string | undefined> {
	const error = { name: "Error", message: "m", [field]: text };
	const event = ErrorEventSchema.parse({ service: "api", method: "GET", status: 500, error });
	return scrub(event).error?.[field];
}

const LIMITS: [Field, number][] = [
	["message", 2048],
	["stack", 4096],
];
// How much of a longer text is read before it is cut to its limit.
const LONGEST = 8192;
const pad = (length: number) =>
	". "
		.repeat(length)
		.slice(0, length - 1)
		.concat(" ");

// Each value, what it becomes, and how much of it is left before the limit.
const AT_THE_LIMIT: [string, string, number][] = [
	[JWT, "[token]", 40],
	["4111111111111111", "[card]", 15],
	["4111 1111 1111 1111", "[card]", 17],
	["jane.example@example.com", "[email]", 13],
	["Bearer abc123def456ghi", "Bearer [token]", 12],
	["Key (email)=(Jane (Jr) Example) taken", "Key (email)=([value]) taken", 22],
];

// Each value, and how much of it is read before the rest is left unread.
const AT_THE_END_OF_WHAT_IS_READ: [string, number][] = [
	[JWT, 40],
	[`${JWT.split(".")[0]}.eyJ${"a".repeat(2000)}.sig`, 1500],
	["4111111111111111", 15],
	["4111 1111 1111 1111", 17],
	["jane.example@example.com", 13],
	["Bearer abc123/def456/ghi789", 24],
	["Key (email)=(Jane (Jr) Example) taken", 25],
];

// Removing these shrinks the text, so its far end comes within the limit.
function shrinking(length: number): string {
	const tokens = `${JWT} `.repeat(Math.floor(length / (JWT.length + 1)));
	return tokens + " ".repeat(length - tokens.length);
}

describe.each([
	["packages/shared", shared],
	["hono.ts", viaHono],
	["client.ts", viaClient],
])("%s", (_, run) => {
	it.each(REMOVED)("removes what is in %j", async (message, expected) => {
		expect(await run(message)).toBe(expected);
		expect(await run(expected)).toBe(expected);
	});

	it.each(KEPT)("leaves %j alone", async (message) => {
		expect(await run(message)).toBe(message);
	});
});

describe.each([
	["packages/shared", shared],
	["hono.ts", viaHono],
	["client.ts", viaClient],
])("%s, when the text is cut", (_, run) => {
	describe.each(LIMITS)("the %s", (field, max) => {
		it.each(AT_THE_LIMIT)("removes %j from across the limit", async (value, placeholder, kept) => {
			const sent = await run(`${pad(max - kept)}${value}`, field);
			expect(sent).toBe(`${pad(max - kept)}${placeholder}`.slice(0, max));
		});

		it.each(AT_THE_END_OF_WHAT_IS_READ)(
			"sends no part of %j left half read",
			async (value, read) => {
				const sent = await run(`${shrinking(LONGEST - read)}${value}`, field);
				expect(sent).toContain("[token]");
				expect(sent?.replaceAll("[token]", "")).not.toMatch(/eyJ|4111|jane|abc123|Jane|Jr|sig/);
			}
		);
	});
});
