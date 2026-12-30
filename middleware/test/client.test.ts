import { ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createFlarebell, type ErrorContext, type FlarebellSettings } from "../client";

const URL_BASE = "https://flarebell.example.com";
const MINUTE = 60_000;
const LIMIT = 256 * 1024;

interface Call {
	path: string;
	headers: Record<string, string>;
	raw: string;
	redirect: RequestInit["redirect"];
	body: { events: SentEvent[] };
}

interface SentEvent {
	method: string;
	route?: string;
	path?: string;
	status: number;
	fingerprint?: string;
	error?: { name: string; message: string; stack?: string };
	version?: { id: string; tag?: string; timestamp?: string };
	count: number;
	timestamp: number;
}

type Answer =
	| number
	| "network"
	| "hang"
	| { status: number; body?: unknown; headers?: Record<string, string> };

let pem: string;
let publicKey: CryptoKey;
let calls: Call[];
let script: (call: Call, number: number) => Answer | Promise<Answer>;
let tokens: number;
let timeouts: { ms: number; abort: () => void }[];
let unhandled: unknown[];
let inFlight: number;
let mostInFlight: number;
const noteUnhandled = (reason: unknown) => unhandled.push(reason);

const tokenAnswer = (): Answer => ({
	status: 201,
	body: {
		token: `fbt_token${++tokens}`,
		expires_at: Math.floor(Date.now() / 1000) + 3600,
		service: "api",
		environment: "production",
	},
});

const healthy: typeof script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : 202);

const eventCalls = () => calls.filter((call) => call.path === "/v1/events");
const tokenCalls = () => calls.filter((call) => call.path === "/v1/auth/token");
const sent = () => eventCalls().flatMap((call) => call.body.events);
const counts = () => sent().map((event) => event.count);
const bytes = (text: string) => new TextEncoder().encode(text).length;
const settle = () => vi.advanceTimersByTimeAsync(0);
const pause = async (ms: number) => {
	await settle();
	await vi.advanceTimersByTimeAsync(ms);
};

const fail = (id: number | string) => new TypeError(`Cannot load item ${id}`);
const context = (extra: Partial<ErrorContext> = {}): ErrorContext => ({
	method: "GET",
	route: "/items/:id",
	path: "/items/42",
	...extra,
});

function settings(extra: FlarebellSettings = {}): FlarebellSettings {
	return {
		url: URL_BASE,
		integrationId: "int-1",
		keyId: "key-1",
		privateKey: pem,
		...extra,
	};
}

const make = (extra: FlarebellSettings = {}) => createFlarebell(settings(extra));

const consoleText = (spy: ReturnType<typeof vi.spyOn>) =>
	spy.mock.calls.map((args: unknown[]) => args.map(String).join(" ")).join("\n");

function parseHeaders(init: RequestInit): Record<string, string> {
	return Object.fromEntries(Object.entries(init.headers ?? {}).map(([k, v]) => [k, String(v)]));
}

function pemOf(pkcs8: ArrayBuffer): string {
	const base64 = btoa(String.fromCharCode(...new Uint8Array(pkcs8)));
	return `-----BEGIN PRIVATE KEY-----\n${base64.match(/.{1,64}/g)?.join("\n")}\n-----END PRIVATE KEY-----\n`;
}

beforeAll(async () => {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, [
		"sign",
		"verify",
	])) as CryptoKeyPair;
	pem = pemOf((await crypto.subtle.exportKey("pkcs8", pair.privateKey)) as ArrayBuffer);
	publicKey = pair.publicKey;
	process.on("unhandledRejection", noteUnhandled);
});

beforeEach(() => {
	vi.useFakeTimers();
	vi.setSystemTime(new Date("2026-12-19T10:00:00Z"));
	calls = [];
	tokens = 0;
	timeouts = [];
	unhandled = [];
	inFlight = 0;
	mostInFlight = 0;
	script = healthy;
	vi.spyOn(console, "warn").mockImplementation(() => {});
	vi.spyOn(console, "error").mockImplementation(() => {});
	vi.spyOn(console, "log").mockImplementation(() => {});
	vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
		const controller = new AbortController();
		timeouts.push({ ms, abort: () => controller.abort() });
		return controller.signal;
	});
	vi.spyOn(crypto.subtle, "importKey").mockResolvedValue({} as CryptoKey);
	vi.spyOn(crypto.subtle, "sign").mockResolvedValue(new ArrayBuffer(64));
	vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
		const url = new URL(input);
		const raw = String(init.body ?? "");
		const call: Call = {
			path: url.pathname,
			headers: parseHeaders(init),
			raw,
			redirect: init.redirect,
			body: raw ? JSON.parse(raw) : { events: [] },
		};
		calls.push(call);
		inFlight += 1;
		mostInFlight = Math.max(mostInFlight, inFlight);
		try {
			const answer = await script(call, calls.length);
			if (answer === "network") throw new TypeError("fetch failed");
			if (answer === "hang") {
				return await new Promise<never>((_, reject) =>
					init.signal?.addEventListener("abort", () => reject(new Error("aborted")))
				);
			}
			const { status, body, headers } =
				typeof answer === "number" ? { status: answer, body: undefined, headers: {} } : answer;
			return {
				status,
				headers: new Headers(headers),
				text: async () => (body === undefined ? "" : JSON.stringify(body)),
			};
		} finally {
			inFlight -= 1;
		}
	});
});

afterEach(async () => {
	await settle();
	expect(unhandled).toEqual([]);
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

describe("signing in and sending", () => {
	it("sends an event the server accepts, with a signed assertion", async () => {
		vi.mocked(crypto.subtle.importKey).mockRestore();
		vi.mocked(crypto.subtle.sign).mockRestore();
		const client = make({ url: `${URL_BASE}/`, version: { id: "a1b2", tag: "v1.2.3" } });
		const error = fail(42);
		client.report(error, context({ path: "/items/42?token=s3cret" }));
		await client.flush();

		expect(calls.map((call) => call.path)).toEqual(["/v1/auth/token", "/v1/events"]);
		const [token, events] = calls;
		const jwt = token.headers.Authorization.replace("Bearer ", "");
		const [head, claims, signature] = jwt.split(".");
		const decode = (part: string) => JSON.parse(atob(part.replace(/-/g, "+").replace(/_/g, "/")));
		expect(decode(head)).toEqual({ alg: "EdDSA", kid: "key-1", typ: "JWT" });
		const { iat, exp, jti, ...rest } = decode(claims);
		expect(rest).toEqual({ iss: "int-1", aud: "flarebell" });
		expect(iat).toBe(Math.floor(Date.now() / 1000));
		expect(exp - iat).toBeLessThanOrEqual(600);
		expect(jti).toMatch(/^[0-9a-f-]{36}$/);
		const signatureBytes = Uint8Array.from(
			atob(signature.replace(/-/g, "+").replace(/_/g, "/")),
			(c) => c.charCodeAt(0)
		);
		const valid = await crypto.subtle.verify(
			"Ed25519",
			publicKey,
			signatureBytes,
			new TextEncoder().encode(`${head}.${claims}`)
		);
		expect(valid).toBe(true);

		expect(events.headers).toEqual({
			Authorization: "Bearer fbt_token1",
			"Content-Type": "application/json",
		});
		expect(events.body).toEqual({
			events: [
				{
					method: "GET",
					route: "/items/:id",
					path: "/items/42",
					status: 500,
					error: {
						name: "TypeError",
						message: "Cannot load item 42",
						stack: expect.stringContaining("at fail ("),
					},
					version: { id: "a1b2", tag: "v1.2.3" },
					count: 1,
					timestamp: Math.floor(Date.now() / 1000),
				},
			],
		});
		expect(ErrorEventSchema.parse({ service: "api", ...events.body.events[0] }).count).toBe(1);
		expect(AbortSignal.timeout).toHaveBeenCalledWith(5000);
	});

	it("accepts a key whose line breaks were written as backslash and n", async () => {
		const client = make({ privateKey: pem.trim().replace(/\n/g, "\\n") });
		client.report(fail(1), context());
		await client.flush();
		expect(crypto.subtle.importKey).toHaveBeenCalledTimes(1);
		expect(eventCalls()).toHaveLength(1);
	});

	it("reuses the token and renews it five minutes before it ends", async () => {
		const client = make();
		client.report(fail(1), context({ fingerprint: "a" }));
		await client.flush();
		client.report(fail(1), context({ fingerprint: "b" }));
		await client.flush();
		expect(tokens).toBe(1);

		vi.setSystemTime(Date.now() + 3600_000 - 5 * MINUTE - 5000);
		client.report(fail(1), context({ fingerprint: "c" }));
		await client.flush();
		expect(tokens).toBe(1);

		vi.setSystemTime(Date.now() + 6000);
		client.report(fail(1), context({ fingerprint: "d" }));
		await client.flush();
		expect(tokens).toBe(2);
		expect(eventCalls().map((call) => call.headers.Authorization)).toEqual([
			"Bearer fbt_token1",
			"Bearer fbt_token1",
			"Bearer fbt_token1",
			"Bearer fbt_token2",
		]);
	});

	it("signs in once for simultaneous sends", async () => {
		let release: (answer: Answer) => void = () => {};
		script = (call) =>
			call.path === "/v1/auth/token"
				? new Promise<Answer>((resolve) => {
						release = resolve;
					})
				: 202;
		const client = make();
		for (let i = 0; i < 5; i++) client.report(fail(1), context({ fingerprint: `f${i}` }));
		await settle();
		const done = client.flush();
		await settle();
		expect(tokenCalls()).toHaveLength(1);
		expect(eventCalls()).toHaveLength(0);
		release(tokenAnswer());
		await done;
		expect(tokenCalls()).toHaveLength(1);
		expect(eventCalls()).toHaveLength(1);
		expect(sent()).toHaveLength(5);
	});

	it("does nothing when it is created", async () => {
		const timers = vi.spyOn(globalThis, "setTimeout");
		make();
		make({ url: undefined });
		await settle();
		expect(calls).toEqual([]);
		expect(timers).not.toHaveBeenCalled();
		expect(vi.getTimerCount()).toBe(0);
	});

	it("keeps its timers from holding a process open", async () => {
		const made: { unref: ReturnType<typeof vi.fn> }[] = [];
		const original = globalThis.setTimeout;
		vi.spyOn(globalThis, "setTimeout").mockImplementation(((fn: () => void, ms: number) => {
			const timer = original(fn, ms) as unknown as { unref: () => void };
			const realUnref = timer.unref.bind(timer);
			const unref = vi.fn(realUnref);
			made.push({ unref });
			return Object.assign(timer, { unref });
		}) as never);
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : 503);
		const client = make();
		client.report(fail(1), context());
		client.report(fail(1), context());
		await settle();
		expect(made.length).toBeGreaterThanOrEqual(2);
		expect(made.every(({ unref }) => unref.mock.calls.length === 1)).toBe(true);
	});
});

describe("answers to the events request", () => {
	async function reportOne(client = make()) {
		client.report(fail(1), context());
		await settle();
		return client;
	}

	it("treats 202 as done and sends nothing again", async () => {
		const client = await reportOne();
		await pause(10 * MINUTE);
		await client.flush();
		expect(eventCalls()).toHaveLength(1);
	});

	it("gets one new token after a 401 and sends the same events again", async () => {
		let first = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (first) {
				first = false;
				return 401;
			}
			return 202;
		};
		const client = await reportOne();
		await client.flush();
		expect(tokenCalls()).toHaveLength(2);
		const [one, two] = eventCalls();
		expect(one.headers.Authorization).toBe("Bearer fbt_token1");
		expect(two.headers.Authorization).toBe("Bearer fbt_token2");
		expect(two.raw).toBe(one.raw);
	});

	it("stops after a second 401, then recovers by itself", async () => {
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : 401);
		const client = await reportOne();
		await client.flush();
		expect(eventCalls()).toHaveLength(2);
		expect(tokenCalls()).toHaveLength(2);

		await pause(MINUTE);
		client.report(fail(1), context({ fingerprint: "later" }));
		await client.flush();
		expect(calls).toHaveLength(4);

		script = healthy;
		await pause(5 * MINUTE);
		client.report(fail(1), context({ fingerprint: "after the pause" }));
		await client.flush();
		expect(sent().at(-1)?.fingerprint).toBe("after the pause");
		expect(sent()).toHaveLength(3);
	});

	it("stops when the token request itself is refused", async () => {
		script = () => 401;
		const client = await reportOne();
		await client.flush();
		expect(calls.map((call) => call.path)).toEqual(["/v1/auth/token"]);
		client.report(fail(1), context({ fingerprint: "x" }));
		await client.flush();
		expect(calls).toHaveLength(1);
		await pause(5 * MINUTE);
		script = healthy;
		client.report(fail(1), context({ fingerprint: "y" }));
		await client.flush();
		expect(eventCalls()).toHaveLength(1);
	});

	it("waits for Retry-After on a 429 and sends the same batch", async () => {
		let limited = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (!limited) return 202;
			limited = false;
			return { status: 429, headers: { "Retry-After": "30" } };
		};
		const client = await reportOne();
		client.report(fail(1), context({ fingerprint: "second" }));
		await settle();
		await vi.advanceTimersByTimeAsync(29_999);
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		const [first, again] = eventCalls();
		expect(again.raw).toBe(first.raw);
		expect(first.body.events).toHaveLength(1);
		await client.flush();
		expect(eventCalls()).toHaveLength(3);
		expect(counts()).toEqual([1, 1, 1]);
	});

	it.each([
		["a word", "soon"],
		["a negative number", "-5"],
		["empty", ""],
		["a fraction", "1.5"],
		["exponent notation", "1e9"],
		["a date", "Wed, 21 Oct 2026 07:28:00 GMT"],
		["a huge number", "99999999999"],
	])("ignores a Retry-After that is %s and backs off instead", async (_, value) => {
		let limited = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (!limited) return 202;
			limited = false;
			return { status: 429, headers: { "Retry-After": value } };
		};
		await reportOne();
		await vi.advanceTimersByTimeAsync(1999);
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(eventCalls()).toHaveLength(2);
	});

	it.each([
		["999999", 300_000],
		["0", 1000],
		["120", 120_000],
	])("reads Retry-After %s as %i ms", async (value, wait) => {
		let limited = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (!limited) return 202;
			limited = false;
			return { status: 429, headers: { "Retry-After": value } };
		};
		await reportOne();
		await vi.advanceTimersByTimeAsync(wait - 1);
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(eventCalls()).toHaveLength(2);
	});

	it("waits longer after each 503, up to five minutes, and starts over after a success", async () => {
		let down = true;
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : down ? 503 : 202);
		const client = await reportOne();
		const times = () => eventCalls().length;
		const waits = [2, 4, 8, 16, 32, 64, 128, 256, 300, 300];
		for (const seconds of waits) {
			const before = times();
			await vi.advanceTimersByTimeAsync(seconds * 1000 - 1);
			expect(times()).toBe(before);
			await vi.advanceTimersByTimeAsync(1);
			expect(times()).toBe(before + 1);
		}
		expect(new Set(eventCalls().map((call) => call.raw)).size).toBe(1);

		down = false;
		await vi.advanceTimersByTimeAsync(300_000);
		const done = times();
		expect(eventCalls().at(-1)?.raw).toBe(eventCalls()[0].raw);
		await client.flush();
		down = true;
		client.report(fail(1), context({ fingerprint: "again" }));
		await settle();
		await vi.advanceTimersByTimeAsync(1999);
		expect(times()).toBe(done + 1);
		await vi.advanceTimersByTimeAsync(1);
		expect(times()).toBe(done + 2);
	});

	it("sends again after a network failure", async () => {
		let down = true;
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : down ? "network" : 202);
		const client = await reportOne();
		down = false;
		await vi.advanceTimersByTimeAsync(2000);
		await client.flush();
		expect(eventCalls()).toHaveLength(2);
		expect(eventCalls()[1].raw).toBe(eventCalls()[0].raw);
	});

	it("gives each request five seconds and sends again after a timeout", async () => {
		let hang = true;
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : hang ? "hang" : 202);
		const client = await reportOne();
		expect(timeouts.map(({ ms }) => ms)).toEqual([5000, 5000]);
		timeouts[1].abort();
		await settle();
		hang = false;
		await vi.advanceTimersByTimeAsync(2000);
		await client.flush();
		expect(eventCalls()).toHaveLength(2);
	});

	it("retries when the token request fails or answers nonsense", async () => {
		const answers: Answer[] = [
			"network",
			503,
			{ status: 201, body: { token: 5 } },
			{ status: 201 },
			tokenAnswer(),
		];
		script = (call) => (call.path === "/v1/auth/token" ? (answers.shift() ?? tokenAnswer()) : 202);
		const client = await reportOne();
		for (const seconds of [2, 4, 8, 16]) await vi.advanceTimersByTimeAsync(seconds * 1000);
		await client.flush();
		expect(tokenCalls()).toHaveLength(5);
		expect(eventCalls()).toHaveLength(1);
	});

	it.each([400, 413, 415])("drops the batch on %i and carries on", async (status) => {
		let rejected = false;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (rejected) return 202;
			rejected = true;
			return status;
		};
		const client = make();
		for (let i = 0; i < 150; i++) client.report(fail(1), context({ fingerprint: `f${i}` }));
		await client.flush();
		expect(eventCalls().map((call) => call.body.events.length)).toEqual([100, 50]);
		await pause(10 * MINUTE);
		expect(eventCalls()).toHaveLength(2);
		expect(console.warn).toHaveBeenCalledTimes(1);
		expect(consoleText(vi.mocked(console.warn))).toContain(`HTTP ${status}`);
	});

	it("tries again after any other status, as it would after a 503", async () => {
		let status = 500;
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : status);
		const client = await reportOne();
		status = 202;
		await vi.advanceTimersByTimeAsync(2000);
		await client.flush();
		expect(eventCalls()).toHaveLength(2);
	});

	it("logs a problem once per kind every five minutes", async () => {
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : 503);
		await reportOne();
		await vi.advanceTimersByTimeAsync(4 * MINUTE);
		expect(eventCalls().length).toBeGreaterThan(5);
		expect(console.warn).toHaveBeenCalledTimes(1);
		await vi.advanceTimersByTimeAsync(6 * MINUTE);
		expect(console.warn).toHaveBeenCalledTimes(2);
	});
});

describe("settings", () => {
	it.each<[string, () => FlarebellSettings, string[]]>([
		["nothing", () => ({}), ["URL", "INTEGRATION_ID", "KEY_ID", "PRIVATE_KEY"]],
		["no url", () => settings({ url: undefined }), ["URL"]],
		["an empty id", () => settings({ integrationId: "" }), ["INTEGRATION_ID"]],
		["no key id", () => settings({ keyId: undefined }), ["KEY_ID"]],
		["an unusable url", () => settings({ url: "not a url" }), ["URL"]],
		["a non-string key", () => settings({ privateKey: 5 as never }), ["PRIVATE_KEY"]],
	])("reports nothing and warns once when given %s", async (_, given, names) => {
		const client = createFlarebell(given());
		client.report(fail(1), context());
		client.report(fail(1), context());
		await client.flush();
		await pause(MINUTE);
		expect(calls).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
		expect(console.warn).toHaveBeenCalledTimes(1);
		const message = consoleText(vi.mocked(console.warn));
		for (const name of names) expect(message).toContain(`FLAREBELL_${name}`);
		expect(message.match(/FLAREBELL_/g)).toHaveLength(names.length);
	});

	it("never logs the values of the settings", () => {
		createFlarebell({ url: "not a url", integrationId: "int-secret", keyId: "key-secret" });
		const message = consoleText(vi.mocked(console.warn));
		expect(message).not.toContain("not a url");
		expect(message).not.toContain("int-secret");
		expect(message).not.toContain("key-secret");
	});

	it("survives settings that are not an object", async () => {
		for (const given of [undefined, null, 5, "x"]) {
			const client = createFlarebell(given as never);
			client.report(fail(1), context());
			await client.flush();
		}
		expect(calls).toEqual([]);
	});

	it.each([
		["text that is not a key", "not a key at all"],
		["a key in a different format", "-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----"],
	])("stops for a while on %s, and logs nothing of it", async (_, privateKey) => {
		vi.mocked(crypto.subtle.importKey).mockRejectedValue(new Error(`bad ${privateKey}`));
		const client = make({ privateKey });
		client.report(fail(1), context());
		await client.flush();
		expect(calls).toEqual([]);
		client.report(fail(1), context({ fingerprint: "x" }));
		await client.flush();
		expect(calls).toEqual([]);
		expect(console.warn).toHaveBeenCalledTimes(1);
		expect(consoleText(vi.mocked(console.warn))).not.toContain(privateKey);

		vi.mocked(crypto.subtle.importKey).mockResolvedValue({} as CryptoKey);
		await pause(5 * MINUTE);
		client.report(fail(1), context({ fingerprint: "y" }));
		await client.flush();
		expect(eventCalls()).toHaveLength(1);
	});

	it("rejects a key that is not valid base64 without asking the server", async () => {
		const client = make({
			privateKey: "-----BEGIN PRIVATE KEY-----\n!!!!\n-----END PRIVATE KEY-----",
		});
		client.report(fail(1), context());
		await client.flush();
		expect(calls).toEqual([]);
		expect(crypto.subtle.importKey).not.toHaveBeenCalled();
	});

	it("rejects a real key of the wrong kind", async () => {
		vi.mocked(crypto.subtle.importKey).mockRestore();
		const rsa = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 1024,
				hash: "SHA-256",
				publicExponent: new Uint8Array([1, 0, 1]),
			},
			true,
			["sign"]
		)) as CryptoKeyPair;
		const privateKey = pemOf(
			(await crypto.subtle.exportKey("pkcs8", rsa.privateKey)) as ArrayBuffer
		);
		const client = make({ privateKey });
		client.report(fail(1), context());
		await client.flush();
		expect(calls).toEqual([]);
		expect(console.warn).toHaveBeenCalledTimes(1);
	});
});

describe("what is sent", () => {
	async function sentFrom(thrown: unknown, ...given: unknown[]) {
		const client = make();
		client.report(thrown, (given.length ? given[0] : context()) as ErrorContext);
		await client.flush();
		return sent()[0];
	}

	it("sends no error for undefined, so a returned 5xx can be reported", async () => {
		const event = await sentFrom(undefined, { method: "GET", status: 503, route: "/x" });
		expect(event).toMatchObject({ status: 503, route: "/x" });
		expect(event.error).toBeUndefined();
	});

	it("fills in the status, drops the query and fragment, and caps the sizes", async () => {
		const event = await sentFrom(fail(1), {
			method: "M".repeat(50),
			route: `/a/${"r".repeat(900)}?x=1`,
			path: `/p/${"p".repeat(2000)}#frag`,
			fingerprint: "f".repeat(300),
			status: 99,
			headers: { authorization: "Bearer hunter2" },
			body: "hunter2",
			env: { SECRET: "hunter2" },
		});
		expect(event.status).toBe(500);
		expect(event.method).toHaveLength(20);
		expect(event.route).toHaveLength(500);
		expect(event.path).toHaveLength(1000);
		expect(event.fingerprint).toHaveLength(200);
		expect(JSON.stringify(event)).not.toContain("hunter2");
		expect(Object.keys(event).sort()).toEqual([
			"count",
			"error",
			"fingerprint",
			"method",
			"path",
			"route",
			"status",
			"timestamp",
		]);
		expect(ErrorEventSchema.parse({ service: "api", ...event }).route).toHaveLength(500);
	});

	it.each([
		[503, 503],
		[404.5, 500],
		[600, 500],
		["500", 500],
		[undefined, 500],
	])("sends status %j as %i", async (status, expected) => {
		expect((await sentFrom(fail(1), context({ status: status as never }))).status).toBe(expected);
	});

	it("falls back to a method name when there is none", async () => {
		for (const given of [null, undefined, {}, { method: 5 }, { method: "" }, "GET"]) {
			expect((await sentFrom(fail(1), given)).method).toBe("UNKNOWN");
			calls = [];
			await vi.advanceTimersByTimeAsync(20_000);
		}
	});

	it("cuts the message and stack at the limits", async () => {
		const error = new Error("m".repeat(5000));
		error.stack = `Error\n${"    at f (a.ts:1:1)\n".repeat(1000)}`;
		const { error: body } = await sentFrom(error);
		expect(body?.message).toHaveLength(2048);
		expect(body?.stack).toHaveLength(4096);
	});

	it("measures size in bytes, not characters", async () => {
		const client = make();
		for (let i = 0; i < 40; i++) {
			const error = new Error("€".repeat(3000));
			error.stack = "€".repeat(5000);
			client.report(error, context({ fingerprint: `f${i}` }));
		}
		await client.flush();
		const requests = eventCalls();
		expect(requests.length).toBeGreaterThanOrEqual(3);
		for (const { raw } of requests) expect(bytes(raw)).toBeLessThanOrEqual(LIMIT);
		expect(requests[0].body.events.length).toBeGreaterThanOrEqual(13);
		expect(sent()).toHaveLength(40);
	});

	it("sends events from different times with their own timestamps", async () => {
		const client = make();
		client.report(fail(1), context({ fingerprint: "a" }));
		await client.flush();
		await vi.advanceTimersByTimeAsync(5000);
		client.report(fail(1), context({ fingerprint: "b" }));
		await client.flush();
		const [a, b] = sent();
		expect(b.timestamp - a.timestamp).toBe(5);
	});

	it("takes the name from an object that looks like an Error from another realm", async () => {
		const foreign = Object.assign(Object.create(null), { name: "Foreign", message: "x" });
		Object.defineProperty(foreign, Symbol.toStringTag, { value: "Error" });
		expect((await sentFrom(foreign)).error).toEqual({ name: "Foreign", message: "x" });
	});
});

describe("scrubbing", () => {
	it("removes emails and query strings from the message, stack, name and paths", async () => {
		const error = new Error("no ada@example.com at https://api.example.com/x?key=s3cret&u=1 ok");
		error.name = "Bad ada@example.com";
		error.stack =
			"Error: ada@example.com\n    at f (https://cdn.example.com/a.js?v=ada@example.com:1:1)";
		const client = make();
		client.report(error, {
			method: "GET",
			route: "/users/ada@example.com?x=1",
			path: "/users/ada@example.com?token=s3cret",
		});
		await client.flush();
		const event = sent()[0];
		expect(event.error?.message).toBe("no [email] at https://api.example.com/x ok");
		expect(event.error?.name).toBe("Bad [email]");
		expect(event.error?.stack).toBe("Error: [email]\n    at f (https://cdn.example.com/a.js)");
		expect(event.route).toBe("/users/[email]");
		expect(event.path).toBe("/users/[email]");
		expect(JSON.stringify(event)).not.toMatch(/ada@|s3cret/);
	});

	it("scrubs before it cuts, so a cut can't leave half an address", async () => {
		const client = make();
		client.report(new Error(`${"x".repeat(2040)} ada.lovelace@example.com`), context());
		await client.flush();
		const { message } = sent()[0].error ?? { message: "" };
		expect(message).toBe(`${"x".repeat(2040)} [email]`.slice(0, 2048));
		expect(message).not.toContain("ada");
	});

	it("drops the unfinished word at the edge of very long input", async () => {
		const shrinking = `http://h.example.com/p?${"q".repeat(1000)} `.repeat(7);
		const text = `${shrinking}${" ".repeat(1018)}ada.lovelace@example.com and more words after it`;
		expect(text.indexOf("ada.lovelace")).toBe(8186);
		const client = make();
		client.report(new Error(text), context());
		await client.flush();
		const { message } = sent()[0].error ?? { message: "" };
		expect(message).not.toContain("ada");
		expect(message.startsWith("http://h.example.com/p http://h.example.com/p ")).toBe(true);
	});

	it("stays quick on very large input", async () => {
		const big = `${"word ".repeat(2_000_000)}ada@example.com`;
		const client = make();
		const error = new Error(big);
		error.stack = big;
		const before = performance.now();
		client.report(error, { method: "GET", path: big, route: big });
		expect(performance.now() - before).toBeLessThan(500);
		await client.flush();
		expect(sent()[0].error?.message.length).toBe(2048);
		expect(bytes(eventCalls()[0].raw)).toBeLessThan(LIMIT);
	});
});

describe("odd things thrown", () => {
	const circular: Record<string, unknown> = { name: "loop" };
	circular.self = circular;
	const brokenError = new Error("fine");
	Object.defineProperty(brokenError, "message", {
		get() {
			throw new Error("getter");
		},
	});
	Object.defineProperty(brokenError, "name", {
		get() {
			throw new Error("getter");
		},
	});
	Object.defineProperty(brokenError, "stack", {
		get() {
			throw new Error("getter");
		},
	});
	const trap = () => {
		throw new Error("trap");
	};

	it.each<[string, unknown, { name: string; message: string }]>([
		["a string", "just text", { name: "NonErrorThrown", message: "just text" }],
		["null", null, { name: "NonErrorThrown", message: "null" }],
		["a number", 42, { name: "NonErrorThrown", message: "42" }],
		["a bigint", 10n, { name: "NonErrorThrown", message: "10" }],
		["a symbol", Symbol("s"), { name: "NonErrorThrown", message: "Symbol(s)" }],
		["an object", { code: 7 }, { name: "NonErrorThrown", message: '{"code":7}' }],
		["a circular object", circular, { name: "NonErrorThrown", message: "[object Object]" }],
		["an object with no prototype", Object.create(null), { name: "NonErrorThrown", message: "{}" }],
		[
			"an object with a throwing getter",
			{
				get message() {
					throw new Error("getter");
				},
			},
			{ name: "NonErrorThrown", message: "[object Object]" },
		],
		[
			"an object whose toString throws",
			{ toString: trap, toJSON: trap },
			{ name: "NonErrorThrown", message: "" },
		],
		["an Error whose fields throw", brokenError, { name: "Error", message: "" }],
		[
			"a proxy that throws on everything",
			new Proxy(
				{},
				{
					get: trap,
					has: trap,
					getPrototypeOf: trap,
					ownKeys: trap,
					getOwnPropertyDescriptor: trap,
				}
			),
			{ name: "NonErrorThrown", message: "" },
		],
		[
			"an error with a name that is not text",
			Object.assign(new Error("x"), { name: 5 }),
			{ name: "5", message: "x" },
		],
	])("reports %s", async (_, thrown, expected) => {
		const client = make();
		expect(() => client.report(thrown, context())).not.toThrow();
		await client.flush();
		expect(sent()).toHaveLength(1);
		expect(sent()[0].error).toMatchObject(expected);
		expect(ErrorEventSchema.safeParse({ service: "api", ...sent()[0] }).success).toBe(true);
	});

	it("survives a context that throws", async () => {
		const hostile = new Proxy({}, { get: trap });
		const client = make();
		expect(() => client.report(fail(1), hostile as never)).not.toThrow();
		await client.flush();
		expect(sent()[0]).toMatchObject({ method: "UNKNOWN", status: 500 });
	});

	it("survives being called with nothing", async () => {
		const client = make();
		expect(() => (client.report as () => void)()).not.toThrow();
		await client.flush();
		expect(sent()).toHaveLength(1);
	});
});

describe("repeats", () => {
	it("sends the first at once and counts the rest into one event per 10 seconds", async () => {
		const client = make();
		for (let i = 0; i < 5; i++) client.report(fail(i), context());
		await settle();
		expect(counts()).toEqual([1]);

		await vi.advanceTimersByTimeAsync(9_999);
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(1);
		expect(counts()).toEqual([1, 4]);

		await vi.advanceTimersByTimeAsync(2000);
		client.report(fail(1), context());
		await settle();
		expect(counts()).toEqual([1, 4]);
		await vi.advanceTimersByTimeAsync(8000);
		expect(counts()).toEqual([1, 4, 1]);

		await vi.advanceTimersByTimeAsync(10_000);
		client.report(fail(1), context());
		await settle();
		expect(counts()).toEqual([1, 4, 1, 1]);
	});

	it("sends what is counted when flush is called, without waiting for the 10 seconds", async () => {
		const client = make();
		for (let i = 0; i < 4; i++) client.report(fail(i), context());
		await client.flush();
		expect(counts()).toEqual([1, 3]);
		await vi.advanceTimersByTimeAsync(20_000);
		expect(counts()).toEqual([1, 3]);
	});

	it("carries the count over if the delayed event never fired", async () => {
		const client = make();
		for (let i = 0; i < 4; i++) client.report(fail(i), context());
		await settle();
		vi.clearAllTimers();
		vi.setSystemTime(Date.now() + 60_000);
		client.report(fail(9), context());
		await client.flush();
		expect(counts()).toEqual([1, 4]);
	});

	it("keeps different errors apart exactly when Flarebell would", async () => {
		const rangeError = () => new RangeError("too big");
		const quoted = (who: string, n: number) => new Error(`user "${who}" has ${n} items`);
		const cases: [unknown, ErrorContext][] = [
			[fail(1), context()],
			[fail(2), context()],
			[fail(3), context({ path: "/items/99" })],
			[quoted("x", 3), context()],
			[quoted("y", 14), context()],
			[rangeError(), context()],
			[undefined, { method: "GET", route: "/x", status: 500 }],
			[undefined, { method: "GET", route: "/x", status: 503 }],
			[undefined, { method: "GET", path: "/files/a", status: 502 }],
			[undefined, { method: "GET", path: "/files/b", status: 502 }],
			[undefined, { method: "GET", path: "/unrouted/12345", status: 500 }],
			[undefined, { method: "GET", path: "/unrouted/67890", status: 500 }],
			[undefined, { method: "GET", path: "/unrouted/abc", status: 500 }],
			[fail(1), context({ fingerprint: "one" })],
			[rangeError(), context({ fingerprint: "one" })],
			[fail(1), context({ fingerprint: "two" })],
		];
		const client = make();
		const first: SentEvent[] = [];
		for (const [thrown, given] of cases) {
			calls = [];
			client.report(thrown, given);
			await client.flush();
			first.push(...sent());
			await vi.advanceTimersByTimeAsync(20_000);
		}
		expect(first).toHaveLength(cases.length);
		const distinct = new Set(
			await Promise.all(
				first.map((event) => fingerprint(ErrorEventSchema.parse({ service: "api", ...event })))
			)
		).size;

		calls = [];
		for (const [thrown, given] of cases) client.report(thrown, given);
		await settle();
		expect(sent()).toHaveLength(distinct);
	});
});

describe("limits on memory and batches", () => {
	it("sends at most 100 events in a request, one request at a time", async () => {
		const client = make();
		for (let i = 0; i < 200; i++) client.report(fail(1), context({ fingerprint: `f${i}` }));
		await client.flush();
		expect(eventCalls().map((call) => call.body.events.length)).toEqual([100, 100]);
		expect(mostInFlight).toBe(1);
	});

	it("holds at most 200 events while it can't send, and drops new ones", async () => {
		script = (call) => (call.path === "/v1/auth/token" ? 503 : 202);
		const client = make();
		for (let i = 0; i < 250; i++) client.report(fail(1), context({ fingerprint: `f${i}` }));
		await settle();
		expect(console.warn).toHaveBeenCalledWith(expect.stringContaining("Too many errors"));
		script = healthy;
		await vi.advanceTimersByTimeAsync(2000);
		await client.flush();
		expect(sent().map((event) => event.fingerprint)).toEqual(
			Array.from({ length: 200 }, (_, i) => `f${i}`)
		);
	});

	it("tracks at most 300 different errors at a time, and drops new ones", async () => {
		const client = make();
		for (let i = 0; i < 200; i++) client.report(fail(1), context({ fingerprint: `a${i}` }));
		await client.flush();
		for (let i = 0; i < 150; i++) client.report(fail(1), context({ fingerprint: `b${i}` }));
		await client.flush();
		expect(sent()).toHaveLength(300);
		expect(sent().at(-1)?.fingerprint).toBe("b99");

		await vi.advanceTimersByTimeAsync(10_000);
		client.report(fail(1), context({ fingerprint: "b149" }));
		await client.flush();
		expect(sent().at(-1)?.fingerprint).toBe("b149");
	});

	it("doesn't grow when the same error repeats", async () => {
		const client = make();
		for (let i = 0; i < 5000; i++) client.report(fail(i), context());
		await client.flush();
		expect(counts()).toEqual([1, 4999]);
	});
});

describe("flush", () => {
	it("settles at once when there is nothing to send", async () => {
		const client = make();
		await expect(client.flush()).resolves.toBeUndefined();
		expect(calls).toEqual([]);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("settles once what it holds is sent, and clears its own timer", async () => {
		const client = make();
		client.report(fail(1), context());
		await client.flush();
		expect(eventCalls()).toHaveLength(1);
		expect(vi.getTimerCount()).toBe(0);
	});

	it("waits for a request that is already on its way", async () => {
		let release: (answer: Answer) => void = () => {};
		script = (call) =>
			call.path === "/v1/auth/token"
				? tokenAnswer()
				: new Promise<Answer>((resolve) => {
						release = resolve;
					});
		const client = make();
		client.report(fail(1), context());
		await settle();
		let settled = false;
		const done = client.flush().then(() => {
			settled = true;
		});
		await settle();
		expect(settled).toBe(false);
		release(202);
		await done;
		expect(settled).toBe(true);
	});

	it("gives up waiting after 15 seconds when sending keeps failing, and keeps the events", async () => {
		script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : 503);
		const client = make();
		client.report(fail(1), context());
		let settled = false;
		const done = client.flush().then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(14_999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(settled).toBe(true);

		script = healthy;
		await vi.advanceTimersByTimeAsync(60_000);
		expect(sent().filter((event) => event.count === 1)).toHaveLength(5);
	});

	it("doesn't wait for a long 429 pause, and the events go out when it ends", async () => {
		let limited = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (!limited) return 202;
			limited = false;
			return { status: 429, headers: { "Retry-After": "60" } };
		};
		const client = make();
		client.report(fail(1), context());
		await settle();
		await client.flush();
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(eventCalls()).toHaveLength(2);
	});

	it("waits for a short 429 pause and sends the batch", async () => {
		let limited = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (!limited) return 202;
			limited = false;
			return { status: 429, headers: { "Retry-After": "5" } };
		};
		const client = make();
		client.report(fail(1), context());
		await settle();
		let settled = false;
		const done = client.flush().then(() => {
			settled = true;
		});
		await vi.advanceTimersByTimeAsync(4999);
		expect(settled).toBe(false);
		await vi.advanceTimersByTimeAsync(1);
		await done;
		expect(eventCalls()).toHaveLength(2);
	});

	it("settles at once while sign-in is paused, and when a pause leaves nothing held", async () => {
		script = () => 401;
		const client = make();
		client.report(fail(1), context());
		await client.flush();
		await expect(client.flush()).resolves.toBeUndefined();
	});

	it("never rejects, whatever fetch does", async () => {
		const failures: (() => unknown)[] = [
			() => {
				throw new Error("sync");
			},
			() => Promise.reject(new Error("async")),
			() => undefined,
			() => ({ status: 202 }),
			() => ({
				status: 201,
				headers: new Headers(),
				text: () => Promise.reject(new Error("body")),
			}),
			() => ({ status: 201, headers: {}, text: async () => "x" }),
		];
		for (const behave of failures) {
			vi.stubGlobal("fetch", behave);
			const client = make();
			client.report(fail(1), context());
			const done = client.flush();
			await vi.advanceTimersByTimeAsync(15_000);
			await expect(done).resolves.toBeUndefined();
		}
	});

	it("can be called many times at once", async () => {
		const client = make();
		client.report(fail(1), context());
		await Promise.all([client.flush(), client.flush(), client.flush()]);
		expect(eventCalls()).toHaveLength(1);
	});
});

describe("when the runtime stops a request halfway", () => {
	it("starts again with the next report instead of waiting for a request that never ends", async () => {
		let stuck = true;
		script = (call) => {
			if (call.path === "/v1/auth/token") return tokenAnswer();
			if (stuck) {
				stuck = false;
				return new Promise<Answer>(() => {});
			}
			return 202;
		};
		const client = make();
		client.report(fail(1), context({ fingerprint: "a" }));
		await settle();
		expect(eventCalls()).toHaveLength(1);
		client.report(fail(1), context({ fingerprint: "b" }));
		await vi.advanceTimersByTimeAsync(9_000);
		expect(eventCalls()).toHaveLength(1);
		await vi.advanceTimersByTimeAsync(2_000);
		client.report(fail(1), context({ fingerprint: "c" }));
		await client.flush();
		expect(eventCalls()).toHaveLength(2);
		expect(eventCalls()[1].body.events.map((event) => event.fingerprint)).toEqual(["a", "b", "c"]);
	});

	it("signs in again if the earlier sign-in never ended", async () => {
		let stuck = true;
		script = (call) => {
			if (call.path !== "/v1/auth/token") return 202;
			if (stuck) {
				stuck = false;
				return new Promise<Answer>(() => {});
			}
			return tokenAnswer();
		};
		const client = make();
		client.report(fail(1), context({ fingerprint: "a" }));
		await settle();
		await vi.advanceTimersByTimeAsync(11_000);
		client.report(fail(1), context({ fingerprint: "b" }));
		await client.flush();
		expect(tokenCalls()).toHaveLength(2);
		expect(sent().map((event) => event.fingerprint)).toEqual(["a", "b"]);
	});
});

describe("behind Cloudflare Access", () => {
	const token = { accessClientId: "id-1.access", accessClientSecret: "secret-1" };
	const report = async (extra: FlarebellSettings) => {
		const client = make(extra);
		client.report(fail(1), context());
		await settle();
		return client;
	};

	it("sends the service token with every request, and follows no redirect with it", async () => {
		await report(token);
		expect(calls.map((call) => call.path)).toEqual(["/v1/auth/token", "/v1/events"]);
		for (const call of calls) {
			expect(call.headers).toMatchObject({
				"CF-Access-Client-Id": "id-1.access",
				"CF-Access-Client-Secret": "secret-1",
				Authorization: expect.stringMatching(/^Bearer ./),
			});
			expect(call.redirect).toBe("manual");
		}
	});

	it.each([
		["ID", { accessClientSecret: "secret-1" }],
		["SECRET", { accessClientId: "id-1.access" }],
	])("reports without the token, and says so, when its %s is missing", async (name, half) => {
		await report(half);
		expect(sent()).toHaveLength(1);
		for (const call of calls) expect(Object.keys(call.headers).join()).not.toContain("CF-Access");
		const message = consoleText(vi.mocked(console.warn));
		expect(message).toContain(`FLAREBELL_ACCESS_CLIENT_${name}`);
		expect(message.match(/FLAREBELL_/g)).toHaveLength(1);
		expect(message).not.toMatch(/secret-1|id-1/);
	});

	it.each([302, 403])(
		"keeps an error that Access refuses with a %i, and sends it later",
		async (status) => {
			script = () => status;
			await report(token);
			expect(eventCalls()).toEqual([]);
			script = healthy;
			await pause(MINUTE);
			expect(sent()).toHaveLength(1);
			expect(consoleText(vi.mocked(console.warn))).not.toMatch(/secret-1|id-1/);
		}
	);
});

describe("what reaches the console", () => {
	it("never contains the key, a token, an assertion or the error", async () => {
		const secrets = [pem.split("\n")[1], "fbt_token", "int-1", "key-1", "needle-in-the-message"];
		const logs = [
			vi.spyOn(console, "warn"),
			vi.spyOn(console, "error"),
			vi.spyOn(console, "log"),
			vi.spyOn(console, "info"),
			vi.spyOn(console, "debug"),
		];
		const statuses = [503, 429, 400, 413, 415, 401, 500, "network" as const];
		for (const status of statuses) {
			script = (call) => (call.path === "/v1/auth/token" ? tokenAnswer() : status);
			const client = make();
			client.report(new Error("needle-in-the-message"), context({ fingerprint: `s${status}` }));
			await settle();
			await vi.advanceTimersByTimeAsync(6 * MINUTE);
		}
		vi.mocked(crypto.subtle.importKey).mockRejectedValue(new Error("needle-in-the-message"));
		const bad = make();
		bad.report(new Error("needle-in-the-message"), context());
		await bad.flush();
		script = () => 401;
		vi.mocked(crypto.subtle.importKey).mockResolvedValue({} as CryptoKey);
		const refused = make();
		refused.report(new Error("needle-in-the-message"), context());
		await refused.flush();
		createFlarebell({ url: "needle-in-the-message" });

		const text = logs.map(consoleText).join("\n");
		expect(text).toContain("[flarebell]");
		for (const secret of secrets) expect(text).not.toContain(secret);
	});
});

describe("browser errors", () => {
	const stack = (fn: string) => `${fn}@https://shop.example/assets/app.js:1:64`;
	const failure = (property: string, fn: string) =>
		Object.assign(new TypeError(`Cannot read properties of undefined (reading '${property}')`), {
			stack: stack(fn),
		});
	const browser = context({ errorKind: "browser" });

	it("leaves it to Flarebell to group two that read alike", async () => {
		const client = make();
		client.report(failure("total", "addItem"), browser);
		client.report(failure("label", "addItem"), browser);
		client.report(failure("total", "removeItem"), browser);
		await client.flush();
		expect(sent().map((event) => event.count)).toEqual([1, 1, 1]);
	});

	it("still counts the same one as a repeat", async () => {
		const client = make();
		for (let i = 0; i < 3; i++) client.report(failure("total", "addItem"), browser);
		await client.flush();
		expect(sent().map((event) => event.count)).toEqual([1, 2]);
	});
});
