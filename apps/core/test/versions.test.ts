// Saying that an error is new in a version, from the event to the page, email and webhook.

import {
	createExecutionContext,
	createMessageBatch,
	createScheduledController,
	env,
	getQueueResult,
	waitOnExecutionContext,
} from "cloudflare:test";
import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { IncidentRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { renderAlert } from "../src/notifier/render";
import { getServiceConfig } from "../src/rules-cache";
import { cleanUp } from "../src/services/retention";
import { deleteService } from "../src/services/services";
import { emails, notifications, seedMember, seedService, tomorrowAt } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
const HOUR = 60 * 60;
const DAY = 24 * HOUR;

const SAYS_NEW = /New in .+\. (Flarebell first heard|This was the first)/;

let token: string;
let apps = 0;
let routes = 0;

const seconds = () => Math.floor(Date.now() / 1000);

/** A new app each time, so that no test knows another's versions. */
async function newApp(): Promise<string> {
	const app = `versions-${apps++}`;
	await seedService(app);
	await seedMember("dev@x.test", { service: app });
	return app;
}

type Version = NonNullable<ErrorEventInput["version"]>;

/** An error with a route of its own unless one is given, so it is one the app hasn't had. */
const event = (app: string, version?: Version, overrides: Partial<ErrorEventInput> = {}) =>
	ErrorEventSchema.parse({
		service: app,
		method: "GET",
		status: 500,
		route: `/route-${routes++}`,
		count: 5,
		error: { name: "TypeError", message: "boom" },
		timestamp: seconds(),
		version,
		...overrides,
	});

type Sent = ReturnType<typeof event>;

async function send(events: Sent[], testEnv: Env = env) {
	expect(await recordEvents(testEnv, events)).toEqual(events.map(() => true));
}

const row = async (e: Sent) =>
	env.DB.prepare("SELECT * FROM incidents WHERE fingerprint = ? AND environment = ?")
		.bind(await fingerprint(e), e.environment)
		.first<IncidentRow>();

const markOf = async (e: Sent) => JSON.parse((await row(e))?.new_in_version ?? "null");

/** An app that has been running v1 for a while. */
async function running(timestamp?: string): Promise<string> {
	const app = await newApp();
	await send([event(app, { id: "v1", timestamp }, { timestamp: seconds() - HOUR })]);
	return app;
}

async function call(path: string) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, { headers: { "Cf-Access-Jwt-Assertion": token } }),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return res.text();
}

const page = async (e: Sent) => call(`/admin/alerts/${(await row(e))?.id}`);

const emailAbout = async (e: Sent) => {
	const route = `GET ${e.route}`;
	const message = (await notifications.sent()).find((m) => m.incident.title.endsWith(route));
	expect(message).toBeDefined();
	return renderAlert(message as NonNullable<typeof message>, { id: "t", name: "Shop" }, ORIGIN);
};

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1000d")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ keys: [jwk] }));
});
afterAll(() => {
	vi.restoreAllMocks();
});
beforeEach(async () => {
	await notifications.reset();
	await emails.reset();
});

describe("an error from a new version", () => {
	it("is marked in D1, on the page and in the email", async () => {
		const app = await running();
		const first = event(app, { id: "v2", tag: "v1.2.3" }, { timestamp: seconds() - 240 });
		const second = event(app, { id: "v2" });
		await send([first]);
		await send([second]);

		expect(await markOf(second)).toEqual({
			id: "v2",
			tag: "v1.2.3",
			heardAt: first.timestamp,
			errorAt: second.timestamp,
		});
		const says =
			"New in v1.2.3. Flarebell first heard from this version 4 minutes before this error.";
		expect(await page(second)).toContain(says);
		const email = await emailAbout(second);
		expect(email.text).toContain(says);
		expect(email.html).toContain(says);
		expect(email.subject).not.toContain("v1.2.3");
		expect(await page(first)).toContain(
			"New in v1.2.3. This was the first error from that version."
		);
	});

	it("is escaped on the page and in the email", async () => {
		const app = await running();
		const e = event(app, { id: "v2", tag: '<img src=x>\n"b"' });
		await send([e]);
		for (const shown of [await page(e), (await emailAbout(e)).html]) {
			expect(shown).not.toContain("<img src=x>");
			expect(shown).toContain("New in &");
		}
		expect((await emailAbout(e)).text).toContain('New in <img src=x> "b".');
	});

	it("is in the replies of the alert operations", async () => {
		const app = await running();
		const e = event(app, { id: "v2" });
		await send([e]);
		const reply = JSON.parse(await call(`/admin/incidents/${(await row(e))?.id}`));
		expect(reply.newInVersion).toMatchObject({ id: "v2" });
	});

	it("isn't marked once an older version has sent it", async () => {
		const app = await running();
		const route = "/seen-before";
		await send([event(app, { id: "v1" }, { route, count: 1 })]);
		const e = event(app, { id: "v2" }, { route });
		await send([e]);
		expect(await markOf(e)).toBeNull();
	});

	it("isn't marked when one batch holds both versions", async () => {
		const app = await running();
		const route = "/both";
		const events = [event(app, { id: "v2" }, { route }), event(app, { id: "v1" }, { route })];
		await send(events);
		expect(await markOf(events[0])).toBeNull();
	});
});

describe("a late error from an old version", () => {
	const made = (hoursAgo: number) => new Date((seconds() - hoursAgo * HOUR) * 1000).toISOString();
	type Made = () => string | undefined;
	/** When the old and the new version were made. */
	const AGES: [string, Made, Made][] = [
		["with timestamps", () => made(30), () => made(2)],
		["without", () => undefined, () => undefined],
	];

	it.each(AGES)("takes the mark away, %s", async (_, oldMade, newMade) => {
		const app = await running(oldMade());
		const e = event(app, { id: "v2", timestamp: newMade() }, { route: `/late-${app}` });
		await send([e]);
		expect(await markOf(e)).not.toBeNull();
		await send([event(app, { id: "v1", timestamp: oldMade() }, { route: e.route, count: 1 })]);
		expect(await markOf(e)).toBeNull();
		expect(await page(e)).not.toMatch(SAYS_NEW);
	});

	it.each(AGES)("that came before leaves the error unmarked, %s", async (_, oldMade, newMade) => {
		const app = await running(oldMade());
		await send([event(app, { id: "v2", timestamp: newMade() })]);
		const route = `/early-${app}`;
		const late = event(app, { id: "v1", timestamp: oldMade() }, { route, count: 1 });
		await send([late]);
		await send([event(app, { id: "v2", timestamp: newMade() }, { route })]);
		expect(await markOf(late)).toBeNull();
	});

	it("that had never failed before isn't marked, by its timestamp", async () => {
		const app = await newApp();
		await send([event(app, { id: "v2", timestamp: made(2) })]);
		const e = event(app, { id: "v1", timestamp: made(30) });
		await send([e]);
		expect(await markOf(e)).toBeNull();
	});

	it("doesn't take a timestamp from the future", async () => {
		const app = await running(made(30));
		const e = event(app, { id: "v2", timestamp: made(-100) });
		await send([e]);
		const stored = await env.DB.prepare(
			"SELECT created_at FROM deployments WHERE org_id = 'default' AND version_id = 'v2' AND tag IS NULL ORDER BY first_seen_at DESC"
		).first<{ created_at: number | null }>();
		expect(stored?.created_at).toBeNull();
		expect(await markOf(e)).not.toBeNull();
	});
});

describe("an app that sends no version", () => {
	it("has the page, email and alert it had before", async () => {
		const app = await newApp();
		const e = event(app);
		await send([e]);
		expect((await row(e))?.new_in_version).toBeNull();
		expect(await page(e)).not.toMatch(SAYS_NEW);
		expect((await emailAbout(e)).text).not.toMatch(SAYS_NEW);
		const count = await env.DB.prepare(
			`SELECT COUNT(*) AS n FROM deployments d JOIN services s ON s.org_id = d.org_id AND s.id = d.service_id
			WHERE d.org_id = 'default' AND s.name = ?`
		)
			.bind(app)
			.first<number>("n");
		expect(count).toBe(0);
	});
});

describe("environments", () => {
	it("don't share versions", async () => {
		const app = await running();
		await send([event(app, { id: "v2" }, { environment: "staging" })]);
		const e = event(app, { id: "v2" });
		await send([e]);
		expect(await markOf(e)).toMatchObject({ errorAt: e.timestamp, heardAt: e.timestamp });
	});
});

/** The queries D1 is asked, one entry for each call to it. */
function counting(fail?: RegExp) {
	const calls: string[] = [];
	const sql = new WeakMap<object, string>();
	const wrap = (statement: D1PreparedStatement, text: string): D1PreparedStatement => {
		const wrapped = {
			bind: (...values: unknown[]): D1PreparedStatement => wrap(statement.bind(...values), text),
			first: (column?: string) => {
				calls.push(text);
				return column === undefined ? statement.first() : statement.first(column);
			},
			all: () => {
				calls.push(text);
				return statement.all();
			},
			run: () => {
				calls.push(text);
				return statement.run();
			},
			real: statement,
		} as unknown as D1PreparedStatement;
		sql.set(wrapped, text);
		return wrapped;
	};
	const DB = {
		prepare: (text: string) => {
			if (fail?.test(text)) throw new Error("D1 is down");
			return wrap(env.DB.prepare(text), text);
		},
		batch: (statements: D1PreparedStatement[]) => {
			calls.push(statements.map((s) => sql.get(s)).join(";"));
			return env.DB.batch(
				statements.map((s) => (s as unknown as { real: D1PreparedStatement }).real)
			);
		},
	} as unknown as D1Database;
	const versions = () => calls.filter((text) => text.includes("deployments")).length;
	return { testEnv: { ...env, DB }, calls, versions };
}

describe("D1", () => {
	it("is asked once a batch for each app and environment, and then not again", async () => {
		const [a, b] = [await newApp(), await newApp()];
		const events = () => [
			event(a, { id: "v1" }),
			event(a, { id: "v2" }),
			event(a, { id: "v1" }, { environment: "staging" }),
			event(b, { id: "v1" }),
		];
		const cold = counting();
		await send(events(), cold.testEnv);
		expect(cold.versions()).toBe(3);
		const warm = counting();
		await send(events(), warm.testEnv);
		expect(warm.versions()).toBe(0);
	});

	it("that fails records the error without a mark, and tells the operator", async () => {
		const app = await running();
		const e = event(app, { id: "v2" });
		await send([e], counting(/deployments/).testEnv);
		expect(await row(e)).toMatchObject({ state: "open", new_in_version: null });
		expect((await emails.sent()).map((m) => m.to)).toEqual(["operator@flarebell.test"]);
	});

	it("records nothing for an app deleted while its settings are still cached", async () => {
		const app = await newApp();
		const config = await getServiceConfig(env, app);
		const key = `service:default:${app}`;
		const cached = (await env.KV.get(key)) as string;
		await deleteService(
			{ env, orgId: "default", actor: "admin@x.test", access: "full" },
			{ serviceId: config?.id as string }
		);
		await env.KV.put(key, cached);
		await send([event(app, { id: "v1" })]);
		expect(await emails.sent()).toEqual([]);
		const kept = await env.DB.prepare("SELECT 1 FROM deployments WHERE service_id = ?")
			.bind(config?.id)
			.all();
		expect(kept.results).toEqual([]);
	});
});

const stored = async (app: string) =>
	(
		await env.DB.prepare(
			`SELECT d.version_id FROM deployments d JOIN services s ON s.org_id = d.org_id AND s.id = d.service_id
			WHERE d.org_id = 'default' AND s.name = ? ORDER BY d.first_seen_at, d.version_id`
		)
			.bind(app)
			.all<{ version_id: string }>()
	).results.map((r) => r.version_id);

const seed = (app: string, id: string, firstSeenAt: number, createdAt: number | null = null) =>
	env.DB.prepare(
		`INSERT INTO deployments (org_id, service_id, environment, version_id, created_at, first_seen_at)
		VALUES ('default', ?, 'production', ?, ?, ?)`
	)
		.bind(app, id, createdAt, firstSeenAt)
		.run();

describe("versions kept", () => {
	it("are at most 200 for each app and environment", async () => {
		const app = await newApp();
		for (let i = 0; i < 199; i++) await seed(app, `old-${i}`, seconds() - DAY);
		const e = event(app, { id: "v200" });
		const past = event(app, { id: "v201" });
		await send([e, past]);
		expect(await stored(app)).toHaveLength(200);
		expect(await stored(app)).toContain("v200");
		expect(await markOf(past)).toBeNull();
		const again = counting();
		await send([event(app, { id: "v201" })], again.testEnv);
		expect(again.versions()).toBe(0);
	});

	it("go with the old data, but for the newest of each app and environment", async () => {
		const night = tomorrowAt(3) + DAY;
		const cut = night - 180 * DAY;
		const quiet = await newApp();
		await seed(quiet, "older", cut - 20);
		await seed(quiet, "newest", cut - 10);
		const busy = await newApp();
		await seed(busy, "gone", cut - 1);
		await seed(busy, "kept", cut);
		// Heard from last, but made before the other.
		const late = await newApp();
		await seed(late, "made-last", cut - 30, 200);
		await seed(late, "heard-last", cut - 20, 100);
		await seed(late, "neither", cut - 40, 50);

		await cleanUp(env, createScheduledController({ scheduledTime: night * 1000 }).scheduledTime);

		expect(await stored(quiet)).toEqual(["newest"]);
		expect(await stored(busy)).toEqual(["kept"]);
		expect(await stored(late)).toEqual(["made-last", "heard-last"]);
	});
});

describe("from the queue", () => {
	it("marks the same", async () => {
		const app = await running();
		const e = event(app, { id: "v2" });
		const batch = createMessageBatch("error-events", [
			{ id: "m", timestamp: new Date(), attempts: 1, body: e },
		]);
		const ctx = createExecutionContext();
		await worker.queue(batch, env);
		expect((await getQueueResult(batch, ctx)).explicitAcks).toEqual(["m"]);
		expect(await markOf(e)).toMatchObject({ id: "v2" });
	});
});
