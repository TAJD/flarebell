// Muting one alert: no email about it until the time is up or someone unmutes it.

import {
	createExecutionContext,
	createMessageBatch,
	createScheduledController,
	env,
	getQueueResult,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import { incidentName, type QueuedNotification, type RecordInput } from "../src/incident-types";
import worker from "../src/index";
import { sendOpenAlerts } from "../src/notifier";
import { sendCatchUps } from "../src/notifier/catch-up";
import { cleanUp } from "../src/services/retention";
import { emails, notifications, seedMember, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
// The next 03:00 UTC but one, so that the sign-in token made at the start still holds.
const START = Math.floor(Date.now() / 1000);
const HOUR = 60 * 60;
const DAY = 24 * HOUR;

const RULE = {
	count: 1,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
	autoResolve: false,
};

let token: string;
let nextId = 0;

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (by: number) => vi.setSystemTime(Date.now() + by * 1000);
const transitions = async () => (await notifications.sent()).map((m) => m.transition);

async function call(method: string, path: string, { body = "", origin = ORIGIN } = {}) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				...(method === "POST" && {
					"Content-Type": "application/x-www-form-urlencoded",
					Origin: origin,
				}),
			},
			body: method === "POST" ? body : undefined,
			redirect: "manual",
		}),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}

const get = async (path: string) => (await call("GET", path)).text;
const post = (path: string, options?: { body?: string; origin?: string }) =>
	call("POST", path, options);
const mute = (id: string, length = "1h") =>
	post(`/admin/alerts/${id}/mute`, { body: `for=${length}` });
const unmute = (id: string) => post(`/admin/alerts/${id}/unmute`);

async function setup(rule = RULE) {
	const fingerprint = `mute-${nextId++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint));
	const input: RecordInput = {
		incident: {
			orgId: "default",
			serviceId: "svc",
			serviceName: "svc",
			environment: "production",
			fingerprint,
			title: `Error ${fingerprint}`,
		},
		rule,
		muted: false,
		events: [],
	};
	const record = () => stub.record({ ...input, events: [{ count: 1, timestamp: seconds() }] });
	const { incidentId: id } = await record();
	const row = () =>
		env.DB.prepare("SELECT state, muted_until FROM incidents WHERE id = ?")
			.bind(id)
			.first<{ state: string; muted_until: number | null }>();
	return { id, stub, record, row, title: `Error ${fingerprint}` };
}

const audits = async (id: string) =>
	(
		await env.DB.prepare("SELECT actor, action FROM audit_log WHERE target = ? ORDER BY rowid")
			.bind(id)
			.all()
	).results;

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1000d")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
		String(input) === `${ISSUER}/cdn-cgi/access/certs`
			? Response.json({ keys: [jwk] })
			: new Response("down", { status: 500 })
	);
	await seedService();
	await seedMember("dev@x.test");
});
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START * 1000);
	await env.DB.batch(
		["audit_log", "notifications", "incidents"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`)
		)
	);
	await notifications.reset();
	await emails.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("muting from the page", () => {
	it("mutes for the length asked and records who did it", async () => {
		for (const [length, lasts] of [
			["1h", HOUR],
			["1d", DAY],
			["1w", 7 * DAY],
			["unmuted", 253_402_300_799 - START],
		] as const) {
			const { id, row, title } = await setup();
			const pressed = await mute(id, length);
			expect(pressed.status).toBe(303);
			expect(pressed.location).toBe(`/admin/alerts?notice=muted&alert=${id}`);
			expect((await row())?.muted_until).toBe(START + lasts);
			expect(await audits(id)).toEqual([{ actor: "admin@x.test", action: "incident.mute" }]);
			expect(await get(pressed.location as string)).toContain(
				`<div class="notice" role="status"><p>Muted: <a href="/admin/alerts/${id}?state=muted">${title}</a></p></div>`
			);
		}
	});

	it("says until when, on the list and the alert's page, in the Muted tab only", async () => {
		const timed = await setup();
		const forever = await setup();
		const other = await setup();
		vi.setSystemTime(Date.UTC(2027, 0, 2, 14, 0));
		await mute(timed.id, "1d");
		await mute(forever.id, "unmuted");

		const review = await get("/admin/alerts");
		expect(review).toContain("1 alert to review");
		expect(review).toContain(other.title);
		expect(review).not.toContain(timed.title);
		expect(review).toContain(">Muted 2</a>");
		expect(review).not.toContain("Muted until");

		const tab = await get("/admin/alerts?state=muted");
		expect(tab).toMatch(
			/<span class="state">Muted until <time datetime="[^"]+">3 Jan 2027, 14:00<\/time><\/span>/
		);
		expect(tab).toContain('<span class="state">Muted until someone unmutes it</span>');
		expect(tab).not.toContain(other.title);

		const page = await get(`/admin/alerts/${timed.id}`);
		expect(page).toMatch(
			/<p class="lede">Muted until <time datetime="[^"]+">3 Jan 2027, 14:00<\/time>\. No emails are sent about it\.<\/p>/
		);
		expect(page).toContain('aria-current="page">Muted 2</a>');
		expect(page).toContain(">Unmute</button>");
		expect(page).not.toContain(">Mute</button>");
		expect(page).not.toContain("you get an email again");
		expect(page).toContain('<li class="action">Muted by admin@x.test, ');
		expect(await get(`/admin/alerts/${forever.id}`)).toContain(
			"Muted until someone unmutes it. No emails are sent about it."
		);
		const unmuted = await get(`/admin/alerts/${other.id}`);
		expect(unmuted).toContain(">Mute</button>");
		expect(unmuted).toContain("Mute means “this isn&#39;t a problem”: emails stop.");
		expect(unmuted).toContain("Acknowledge means “I&#39;m on it”");
		expect((await other.row())?.muted_until).toBeNull();
	});

	it("shows an acknowledged alert's state in the Muted tab, and names it after a press", async () => {
		const { id, title } = await setup();
		await mute(id);
		const acked = await post(`/admin/alerts/${id}/ack`);
		expect(await get(acked.location as string)).toContain(`?state=acked">${title}</a>`);
		expect(await get("/admin/alerts?state=muted")).toContain(
			'<span class="state">Acknowledged</span>'
		);
	});

	it("promises the next error's email only while the alert is open", async () => {
		const { id, stub } = await setup();
		await mute(id);
		expect(await get(`/admin/alerts/${id}`)).toContain("The next new error sends one.");
		await stub.resolve("sam@x.test");
		const page = await get(`/admin/alerts/${id}`);
		expect(page).toContain("Unmute to get emails again if the error comes back.");
		expect(page).not.toContain("The next new error sends one.");
	});

	it("changes nothing when pressed twice, either way", async () => {
		const { id, row } = await setup();
		await mute(id, "1d");
		const again = await mute(id, "1w");
		expect(again.location).toBe(`/admin/alerts/${id}?notice=stillmuted`);
		expect((await row())?.muted_until).toBe(START + DAY);
		expect(await get(again.location as string)).toContain(
			"Nothing changed. This alert was already muted."
		);

		const lifted = await unmute(id);
		expect(lifted.location).toBe(`/admin/alerts/${id}?notice=unmuted`);
		expect(await get(lifted.location as string)).toContain(
			"Unmuted. The next new error sends an email."
		);
		const twice = await unmute(id);
		expect(twice.location).toBe(`/admin/alerts/${id}?notice=notmuted`);
		expect(await get(twice.location as string)).toContain(
			"Nothing changed. This alert wasn&#39;t muted."
		);
		expect(await audits(id)).toEqual([
			{ actor: "admin@x.test", action: "incident.mute" },
			{ actor: "admin@x.test", action: "incident.unmute" },
		]);
	});

	it.each(["1y", "3600", ""])("refuses the length %j", async (length) => {
		const { id, row } = await setup();
		expect((await mute(id, length)).status).toBe(400);
		expect((await row())?.muted_until).toBeNull();
	});

	it.each(["mute", "unmute"])("refuses a %s from another site", async (action) => {
		const { id, row } = await setup();
		if (action === "unmute") await mute(id);
		const before = await row();
		const refused = await post(`/admin/alerts/${id}/${action}`, {
			body: "for=1h",
			origin: "https://evil.test",
		});
		expect(refused.status).toBe(403);
		expect(await row()).toEqual(before);
	});

	it.each(["mute", "unmute"])(
		"says nothing changed after signing in during a %s",
		async (action) => {
			const { id } = await setup();
			expect((await call("GET", `/admin/alerts/${id}/${action}`)).location).toBe(
				`/admin/alerts/${id}?notice=signin`
			);
		}
	);

	it("is counted as not muted as soon as the time is up, before the row is saved again", async () => {
		const { id, title, row } = await setup();
		await mute(id);
		advance(HOUR);
		expect((await row())?.muted_until).toBe(START + HOUR);
		const review = await get("/admin/alerts");
		expect(review).toContain("1 alert to review");
		expect(review).toContain(title);
		expect(review).toContain(">Muted 0</a>");
		expect(await get(`/admin/alerts/${id}`)).not.toContain("No emails are sent about it.");
	});
});

describe("a muted alert", () => {
	it("sends nothing while it opens, counts, resolves itself and comes back", async () => {
		// It resolves well inside the counting window, where the old counts would reopen it.
		const rule = { ...RULE, count: 3, windowMin: 60, resolveAfterMin: 2, autoResolve: true };
		const { id, stub, record, row } = await setup(rule);
		await record();
		await record();
		await mute(id, "1w");
		await notifications.reset();
		advance(3 * 60);
		await runDurableObjectAlarm(stub);
		expect((await row())?.state).toBe("resolved");
		// The counts were cleared, so it takes the rule's three again.
		await record();
		await record();
		expect((await row())?.state).toBe("resolved");
		await record();
		expect((await row())?.state).toBe("regressed");
		expect(await transitions()).toEqual([]);
		expect((await row())?.muted_until).toBe(START + 7 * DAY);
	});

	it("is unmuted by its alarm, and emails on the next error", async () => {
		const { id, stub, record, row } = await setup();
		await mute(id);
		await record();
		await notifications.reset();
		const alarmAt = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		expect(alarmAt).toBeLessThanOrEqual((START + HOUR) * 1000);
		advance(HOUR);
		await runDurableObjectAlarm(stub);
		expect((await row())?.muted_until).toBeNull();
		expect(await transitions()).toEqual([]);
		advance(60);
		await record();
		expect(await transitions()).toEqual(["still_firing"]);
	});

	it("drops an email that was queued before it was muted", async () => {
		const { id } = await setup();
		const [body] = await notifications.sent();
		await mute(id);
		await deliver(body);
		expect(await emails.sent()).toEqual([]);
		await unmute(id);
		await deliver(body);
		expect(await emails.sent()).toHaveLength(1);
	});

	it("doesn't lose a press made while the alert is being saved", async () => {
		const { stub, record, row } = await setup();
		const { writing, release } = await runInDurableObject(stub, (object) => {
			const db = (object as unknown as { env: Env }).env.DB;
			const prepare = db.prepare.bind(db);
			let release = () => {};
			const gate = new Promise<void>((done) => {
				release = done;
			});
			const writing = new Promise<void>((started) => {
				let held = false;
				vi.spyOn(db, "prepare").mockImplementation((sql) => {
					const statement = prepare(sql);
					if (held || !sql.includes("INSERT INTO incidents")) return statement;
					held = true;
					return {
						bind: (...values: unknown[]) => ({
							first: async () => {
								started();
								await gate;
								return statement.bind(...values).first();
							},
						}),
					} as unknown as D1PreparedStatement;
				});
			});
			return { writing, release };
		});
		// Past the gap between saves, so that this error is saved.
		advance(10 * 60);
		const late = record();
		await writing;
		const press = stub.mute(HOUR, "sam@x.test");
		await vi.waitFor(async () =>
			expect(
				await runInDurableObject(stub, (_, state) => state.storage.kv.get("incident"))
			).toHaveProperty("mutedUntil")
		);
		await runInDurableObject(stub, () => release());
		await Promise.all([late, press]);
		expect((await row())?.muted_until).toBe(seconds() + HOUR);
		vi.restoreAllMocks();
	});

	it("is not deleted each night, nor picked again", async () => {
		const { id, stub, row } = await setup();
		await stub.resolve("sam@x.test");
		await mute(id, "unmuted");
		const later = Math.floor(START / DAY) * DAY + 200 * DAY + 3 * HOUR;
		vi.setSystemTime(later * 1000);
		const expire = vi.fn(async () => true);
		await cleanUp(
			{ ...env, INCIDENT: { getByName: () => ({ expire }) } as unknown as Env["INCIDENT"] },
			createScheduledController({ scheduledTime: later * 1000 }).scheduledTime
		);
		expect(expire).not.toHaveBeenCalled();
		expect(await stub.expire(later)).toBe(false);
		expect((await row())?.state).toBe("resolved");
	});
});

async function deliver(body: QueuedNotification, testEnv: Env = env, attempts = 1) {
	const batch = createMessageBatch("notifications", [
		{ id: "m", timestamp: new Date(), attempts, body },
	]);
	const ctx = createExecutionContext();
	await worker.queue(batch, testEnv);
	await getQueueResult(batch, ctx);
}

const down: Env = {
	...env,
	EMAIL: { send: () => Promise.reject(new Error("no")) } as unknown as SendEmail,
};

describe("other emails", () => {
	const subjects = async () => (await emails.sent()).map((e) => e.subject);
	const opened = async () => {
		const [body] = await notifications.sent();
		await notifications.reset();
		return body;
	};

	it("leave a muted alert out of the summary, also once the mute has ended", async () => {
		const first = await setup({ ...RULE, hourlyCap: 1 });
		await deliver(await opened());
		const held = await setup({ ...RULE, hourlyCap: 1 });
		await deliver(await opened());
		const [summary] = (await notifications.sent()) as unknown as QueuedNotification[];
		await emails.reset();

		await mute(held.id);
		await unmute(held.id);
		advance(HOUR);
		await deliver(summary);

		expect(await emails.sent()).toEqual([]);
		expect(await get(`/admin/alerts/${held.id}`)).toContain("Held back by the hourly limit");
		expect(first.id).not.toBe(held.id);
	});

	it("leave a muted alert out of a summary sent during the mute", async () => {
		const held = await setup();
		await mute(held.id);
		await env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition,
				status, sent_at)
			VALUES ('late', 'default', ?, 'late', 'dev@x.test', 'open', 'capped', ?)`
		)
			.bind(held.id, seconds())
			.run();
		await deliver({ id: "s", transition: "summary", orgId: "default", recipient: "dev@x.test" });
		expect(await emails.sent()).toEqual([]);
	});

	it("leave a muted alert out of the catch-up, also once the mute has ended", async () => {
		const missed = await setup();
		const body = await opened();
		for (let attempt = 1; attempt <= 6; attempt++) await deliver(body, down, attempt);
		await emails.reset();

		await mute(missed.id);
		await sendCatchUps(env);
		await unmute(missed.id);
		advance(5 * 60);
		await sendCatchUps(env);

		expect(await subjects()).toEqual([]);
	});

	it("leave a muted alert out of the catch-up when the row wasn't dropped by the press", async () => {
		const { stub } = await setup();
		const body = await opened();
		for (let attempt = 1; attempt <= 6; attempt++) await deliver(body, down, attempt);
		await emails.reset();
		await stub.mute(HOUR);
		await sendCatchUps(env);
		expect(await emails.sent()).toEqual([]);
	});

	it("leave a muted alert out of what a new member is told is open", async () => {
		const muted = await setup();
		const open = await setup();
		await mute(muted.id);
		await seedMember("new@x.test");
		const member = await env.DB.prepare(
			"SELECT id FROM team_members WHERE email = 'new@x.test'"
		).first<string>("id");
		await sendOpenAlerts(env, "default", member as string);
		const [email] = await emails.sent();
		expect(email.text).toContain(open.title);
		expect(email.text).not.toContain(muted.title);
		await env.DB.prepare("DELETE FROM team_members WHERE email = 'new@x.test'").run();
	});

	it("don't count a dropped email as one that reached anyone", async () => {
		const { id } = await setup({ ...RULE, hourlyCap: 1 });
		await env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition,
				status, sent_at)
			VALUES ('held', 'default', ?, 'held', 'gone@x.test', 'open', 'capped', ?)`
		)
			.bind(id, START)
			.run();
		await mute(id);
		await env.DB.prepare("UPDATE team_members SET verified_at = NULL").run();
		expect(await get("/admin/alerts?state=muted")).toContain("Nobody was emailed");
		await env.DB.prepare("UPDATE team_members SET verified_at = 1").run();
	});
});
