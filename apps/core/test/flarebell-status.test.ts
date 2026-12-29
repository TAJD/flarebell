// The banner and the Status page, which say whether Flarebell itself is working.
import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { log } from "../src/notifier";
import { HELD, markMissed } from "../src/notifier/missed";
import { emails, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const START = Date.UTC(2026, 11, 18, 14, 2) / 1000;
const DOWN = "E_INTERNAL_SERVER_ERROR";
const CANT_SEND = "Flarebell can't send email.";

let token: string;
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

async function get(path: string, testEnv: Env = env, headers: Record<string, string> = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://flarebell.test${path}`, {
			headers: { "Cf-Access-Jwt-Assertion": token, Accept: "text/html", ...headers },
		}),
		testEnv,
		ctx
	);
	const text = (await res.text()).replaceAll("&#39;", "'");
	await waitOnExecutionContext(ctx);
	return {
		res,
		text,
		plain: text
			.replace(/<style>[\s\S]*<\/style>|<[^>]+>/g, "")

			.replace(/\s+/g, " "),
	};
}

const banner = async (testEnv?: Env) =>
	(await get("/admin/alerts", testEnv)).text.match(
		/<section class="fault"[\s\S]*?<\/section>/
	)?.[0];
const status = async (testEnv?: Env) => (await get("/admin/status", testEnv)).plain;

const email = async (
	messageId: string,
	error: string | null,
	{ to = "a@example.com", alert = messageId, org = "default" } = {}
) => {
	await env.DB.batch([
		env.DB.prepare(
			`INSERT OR IGNORE INTO incidents (id, org_id, service_id, environment, fingerprint, title,
				state, count, first_seen_at, last_seen_at, updated_at)
			VALUES (?1, ?2, ?3, 'production', ?1, 'Error', 'open', 1, 1, 1, 1)`
		).bind(alert, org, `svc-${org}`),
		log(env.DB, {
			orgId: org,
			incidentId: alert,
			messageId,
			recipient: to,
			transition: "open",
			status: error ? "failed" : "sent",
			...(error ? { error } : {}),
		}),
	]);
};

const withQueue = (metrics: () => Promise<unknown>): Env => ({
	...env,
	ERROR_EVENTS: { metrics } as unknown as Env["ERROR_EVENTS"],
});
const waiting = (backlogCount: number, minutes: number) =>
	withQueue(async () => ({
		backlogCount,
		backlogBytes: 1,
		oldestMessageTimestamp: new Date(Date.now() - minutes * 60_000),
	}));

const noDatabase: Env = {
	...env,
	DB: {
		prepare: () => {
			throw new Error("D1_ERROR: no");
		},
		batch: () => Promise.reject(new Error("D1_ERROR: no")),
	} as unknown as D1Database,
};

beforeAll(async () => {
	await seedService("svc-default");
	await seedService("svc-other", "other");
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [jwk] }));
	token = await new SignJWT({ email: "admin@example.com" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience(env.ACCESS_AUD as string)
		.setExpirationTime(START + 30 * 86_400)
		.sign(keys.privateKey);
});

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START * 1000);
	await emails.reset();
	await env.DB.batch(
		["notifications", "incidents"].map((table) => env.DB.prepare(`DELETE FROM ${table}`))
	);
});

afterEach(() => {
	vi.useRealTimers();
});

describe("email", () => {
	it("shows no banner when nothing is wrong", async () => {
		expect(await banner()).toBeUndefined();
		expect(await status()).toContain("No email has been sent yet.");
		await email("m1", null);
		expect(await banner()).toBeUndefined();
		const page = await status();
		expect(page).toContain("The last email went out 18 Dec 2026, 14:02.");
		expect(page).toContain("No alerts are waiting to be sent.");
	});

	it("says since when it can't send, on every page, until an email goes out", async () => {
		await email("m0", null);
		advance(1);
		await email("m1", DOWN);
		advance(5);
		await email("m1", DOWN);
		await email("m2", DOWN);
		const shown = await banner();
		expect(shown).toContain(CANT_SEND);
		expect(shown).toContain("18 Dec 2026, 14:03</time> UTC.");
		expect(shown).toContain("nobody is emailed about them");
		for (const path of ["/admin/apps", "/admin/keys", "/admin/projektor", "/admin/status"]) {
			expect((await get(path)).text, path).toContain('<section class="fault"');
		}
		expect((await get("/admin/alerts/gone")).text).toContain('<section class="fault"');

		advance(1);
		await email("m1", null);
		expect(await banner()).toBeUndefined();
	});

	it("keeps the banner while alerts wait for a catch-up", async () => {
		await email("m1", DOWN);
		await markMissed(env.DB, "default", "m1", START).run();
		advance(3 * 24 * 60);
		expect(await banner()).toContain("18 Dec 2026, 14:02");
	});

	it("counts the alerts that are waiting, not their emails", async () => {
		await email("m1", DOWN, { alert: "one" });
		await email("m1", DOWN, { alert: "one", to: "b@example.com" });
		expect(await status()).toContain("1 alert is waiting to be sent.");
		await email("m2", DOWN, { alert: "two" });
		expect(await status()).toContain("2 alerts are waiting to be sent.");
	});

	it.each(["E_RECIPIENT_NOT_ALLOWED", "E_DELIVERY_FAILED"])(
		"isn't failing when one address can't receive email: %s",
		async (code) => {
			await email("m1", code);
			await email("m2", HELD);
			expect(await banner()).toBeUndefined();
			const page = await status();
			expect(page).not.toContain(CANT_SEND);
			expect(page).toContain("2 alerts are waiting to be sent.");
			expect(page).toContain("An address that can't receive email can hold one up.");
		}
	);

	it("isn't failing when the same email reached somebody else", async () => {
		await email("m1", null, { to: "b@example.com" });
		advance(1);
		await email("m1", DOWN);
		expect(await banner()).toBeUndefined();
	});

	it("ignores another organisation's emails", async () => {
		await email("m1", DOWN, { org: "other" });
		expect(await banner()).toBeUndefined();
	});
});

describe("errors waiting to be saved", () => {
	it("says how many there are", async () => {
		expect(await status()).toContain("Errors waiting to be saved None.");
		const page = await status(waiting(1234, 1));
		expect(page).toContain("1,234 error reports are waiting.");
		expect(await banner(waiting(1234, 1))).toBeUndefined();
	});

	it("shows the banner once the oldest has waited five minutes", async () => {
		const shown = await banner(waiting(1, 5));
		expect(shown).toContain("Flarebell is behind with saving errors.");
		expect(shown).toContain("13:57");
	});

	it("says when the queue doesn't answer, and still shows the rest", async () => {
		const page = await status(withQueue(() => Promise.reject(new Error("no"))));
		expect(page).toContain("Cloudflare didn't say how many there are");
		expect(page).toContain("Database Working.");
	});
});

describe("the database", () => {
	it("says that it isn't answering", async () => {
		const { res, text, plain } = await get("/admin/status", noDatabase);
		expect(res.status).toBe(200);
		expect(text).toContain('<section class="fault"');
		expect(plain).toContain("Flarebell's database isn't answering.");
		expect(plain).toContain("Email Unknown");
	});

	it("shows the banner in place of a page that needs it", async () => {
		const { res, text, plain } = await get("/admin/alerts", noDatabase);
		expect(res.status).toBe(503);
		expect(res.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
		expect(text).toContain('<section class="fault"');
		expect(plain).toContain("This page needs the database.");
	});

	it("leaves other errors, and answers that aren't pages, as they were", async () => {
		const json = await get("/admin/teams", noDatabase, { Accept: "application/json" });
		expect(json.res.status).toBe(500);
		expect(JSON.parse(json.text)).toEqual({ error: "Internal Server Error" });
	});
});
