// An alert's timeline: what it did by itself, and the notes people add.

import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { operations, runOperation } from "../src/admin/operations";
import type { Env } from "../src/env";
import type { Incident } from "../src/incident";
import { incidentName, type RecordInput } from "../src/incident-types";
import worker from "../src/index";
import type { ServiceCtx } from "../src/services/context";
import { ahead, notifications, runDue, seedMember, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
const START = Math.floor(ahead() / 1000);
const HOUR = 60 * 60;

const RULE = {
	count: 1,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 60,
	hourlyCap: 20,
	enabled: true,
};

let token: string;
let nextId = 0;

const seconds = () => Math.floor(Date.now() / 1000);
const advance = (by: number) => vi.setSystemTime(Date.now() + by * 1000);

async function call(method: string, path: string, body?: Record<string, string>) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				...(body && { "Content-Type": "application/x-www-form-urlencoded", Origin: ORIGIN }),
			},
			body: body && new URLSearchParams(body).toString(),
			redirect: "manual",
		}),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}

const page = async (id: string) => (await call("GET", `/admin/alerts/${id}`)).text;
const note = (id: string, text: string) => call("POST", `/admin/alerts/${id}/note`, { text });

/** The entries of "What happened", newest first, as text. */
function timeline(html: string): string[] {
	const list =
		/<ol class="happened">([\s\S]*?)<\/ol>\s*<p>All times|<ol class="happened">([\s\S]*)/.exec(
			html
		);
	const found = (list?.[1] ?? list?.[2] ?? "").split(/<li class="action">|<li><details>/).slice(1);
	return found.map((entry) =>
		entry
			.split(/<\/summary>|<\/li>/)[0]
			.replace(/<[^>]*>/g, " ")
			.replace(/\s+/g, " ")
			.trim()
			.replace(/, \d{1,2} \w{3} \d{4}, \d\d:\d\d.*$/, "")
	);
}

async function setup({ muted = false, service = "svc", autoResolve = true } = {}) {
	const fingerprint = `history-${nextId++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", service, "production", fingerprint));
	const input: RecordInput = {
		incident: {
			orgId: "default",
			serviceId: service,
			serviceName: service,
			environment: "production",
			fingerprint,
			title: `Error ${fingerprint}`,
		},
		rule: { ...RULE, autoResolve },
		muted,
		events: [],
	};
	const recordOnly = () => stub.record({ ...input, events: [{ count: 1, timestamp: seconds() }] });
	const record = async () => {
		const result = await recordOnly();
		await runDue(stub);
		return result;
	};
	/** Quiet long enough to resolve itself. */
	const goQuiet = async () => {
		advance(HOUR);
		await runDurableObjectAlarm(stub);
	};
	return { stub, record, recordOnly, goQuiet, fingerprint };
}

const history = async (fingerprint: string) =>
	(
		await env.DB.prepare(
			`SELECT h.id, h.kind, h.actor, h.body, h.at FROM incident_history h
			JOIN incidents i ON i.org_id = h.org_id AND i.id = h.incident_id
			WHERE h.org_id = 'default' AND i.fingerprint = ? ORDER BY h.at, h.rowid`
		)
			.bind(fingerprint)
			.all<{ id: string; kind: string; actor: string | null; body: string | null; at: number }>()
	).results;
const kinds = async (fingerprint: string) => (await history(fingerprint)).map((row) => row.kind);

async function sent(incidentId: string, messageId: string, transition: string, at = seconds()) {
	await env.DB.prepare(
		`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
		VALUES (?1, 'default', ?2, ?3, 'dev@x.test', ?4, 'sent', ?5)`
	)
		.bind(crypto.randomUUID(), incidentId, messageId, transition, at)
		.run();
}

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
	await seedService("unconfirmed");
	await seedMember("new@x.test", { service: "unconfirmed", verified: false });
});
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START * 1000);
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("what an alert does by itself", () => {
	it.each([
		["with email", {}],
		["in an environment without email", { muted: true }],
		["with nobody confirmed", { service: "unconfirmed" }],
	])("is recorded once each, %s", async (_, options) => {
		const { record, goQuiet, fingerprint } = await setup(options);
		await record();
		await record();
		await goQuiet();
		await record();
		await record();
		expect(await kinds(fingerprint)).toEqual(["open", "resolved", "regressed"]);
		const rows = await history(fingerprint);
		expect(rows.map((row) => row.at)).toEqual([START, START + HOUR, START + HOUR]);
		const ids = (await notifications.sent()).map((message) => message.id);
		if (!("muted" in options)) expect(rows.map((row) => row.id)).toEqual(ids);
		else expect(ids).toEqual([]);
	});

	it("is recorded while the alert is muted", async () => {
		const { stub, record, goQuiet, fingerprint } = await setup();
		await record();
		await stub.mute(null);
		await goQuiet();
		await record();
		expect(await kinds(fingerprint)).toEqual(["open", "resolved", "regressed"]);
		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["open"]);
	});

	it("is saved before its email, trying again until the database takes it", async () => {
		const { stub, record, fingerprint } = await setup();
		await env.DB.prepare(
			`CREATE TRIGGER refuse BEFORE INSERT ON incident_history
			BEGIN SELECT RAISE(ABORT, 'no'); END`
		).run();
		try {
			await record();
			expect(await notifications.sent()).toEqual([]);
			expect(await history(fingerprint)).toEqual([]);
		} finally {
			await env.DB.prepare("DROP TRIGGER refuse").run();
		}
		advance(30);
		await runDurableObjectAlarm(stub);
		const [message] = await notifications.sent();
		expect(await history(fingerprint)).toMatchObject([{ id: message.id, kind: "open", at: START }]);
		advance(30);
		await runDurableObjectAlarm(stub);
		expect(await kinds(fingerprint)).toEqual(["open"]);
	});

	it("holds back an email queued during a write until its own moment is saved", async () => {
		const { stub, recordOnly, fingerprint } = await setup();
		const { writing, release } = await runInDurableObject(stub, (object) => {
			const db = (object as unknown as { env: Env }).env.DB;
			const batch = db.batch.bind(db);
			let release = () => {};
			const gate = new Promise<void>((done) => {
				release = done;
			});
			const writing = new Promise<void>((started) => {
				vi.spyOn(db, "batch")
					.mockImplementationOnce(async (statements) => {
						started();
						await gate;
						return batch(statements);
					})
					.mockRejectedValueOnce(new Error("database unavailable"));
			});
			return { writing, release };
		});
		vi.spyOn(console, "error").mockImplementation(() => {});
		// Not `record`, which would also run the retry of the save that fails here.
		const opening = recordOnly();
		await writing;
		advance(HOUR);
		const quiet = runInDurableObject(stub, (object: Incident) => object.alarm());
		await vi.waitFor(async () =>
			expect(
				await runInDurableObject(stub, (_, state) => state.storage.kv.get("incident"))
			).toHaveProperty("state", "resolved")
		);
		// Workers only lets the object's own code wake what is waiting in it.
		await runInDurableObject(stub, () => release());
		await Promise.all([opening, quiet]);
		expect(await kinds(fingerprint)).toEqual(["open"]);
		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["open"]);
	});

	it("leaves out a person's resolve and undo, which the audit log has", async () => {
		const { stub, record, fingerprint } = await setup();
		await record();
		await stub.ack("sam@x.test");
		await stub.resolve("sam@x.test");
		await stub.undoResolve();
		expect(await kinds(fingerprint)).toEqual(["open"]);
	});
});

describe("the timeline", () => {
	it("makes one line of a moment and its email, and shows each without the other", async () => {
		const { record, goQuiet } = await setup();
		const { incidentId } = await record();
		const [opened] = await notifications.sent();
		await sent(incidentId, opened.id, "open");
		advance(60);
		await sent(incidentId, "before-moments", "still_firing");
		await goQuiet();
		expect(timeline(await page(incidentId))).toEqual([
			"Went quiet and resolved",
			"Reminder, 1 person emailed",
			"Alert opened, 1 person emailed",
		]);
	});

	it("keeps a note through the alert resolving and coming back", async () => {
		const { record, goQuiet } = await setup({ muted: true });
		const { incidentId } = await record();
		advance(60);
		await note(incidentId, "rolled back to v1.2.2");
		await goQuiet();
		advance(60);
		await record();
		const text = await page(incidentId);
		expect(timeline(text)).toEqual([
			"Alert back again",
			"Went quiet and resolved",
			"rolled back to v1.2.2 Note by admin@x.test",
			"Alert opened",
		]);
		expect(text).toContain(`<time datetime="${new Date((START + 60) * 1000).toISOString()}">`);
	});

	it("splits reminders around a note", async () => {
		const { record } = await setup({ muted: true, autoResolve: false });
		const { incidentId } = await record();
		for (const [messageId, after] of [
			["r1", 10],
			["r2", 20],
			["r3", 40],
		] as const) {
			await sent(incidentId, `${incidentId}-${messageId}`, "still_firing", START + after);
		}
		advance(30);
		await note(incidentId, "looking");
		expect(timeline(await page(incidentId)).slice(0, 3)).toEqual([
			"Reminder, 1 person emailed",
			"looking Note by admin@x.test",
			"2 reminders emailed",
		]);
	});

	it("shows only the latest 100 notes, however often the alert came back", async () => {
		const { record } = await setup({ muted: true });
		const { incidentId } = await record();
		const add = (kind: string, body: string | null, at: number) =>
			env.DB.prepare(
				`INSERT INTO incident_history (id, org_id, incident_id, kind, actor, body, at)
				VALUES (?, 'default', ?, ?, 'a@x.test', ?, ?)`
			).bind(crypto.randomUUID(), incidentId, kind, body, at);
		await env.DB.batch([
			...Array.from({ length: 100 }, (_, i) => add("note", `note number ${i}.`, START + i)),
			...Array.from({ length: 60 }, (_, i) => add("regressed", null, START + 200 + i)),
		]);
		let text = await page(incidentId);
		expect(text).toContain("note number 0.");
		expect(text).not.toContain("notes are shown");

		await add("note", "one more.", START + 500).run();
		text = await page(incidentId);
		expect(text).toContain("Only the latest 100 notes are shown.");
		expect(text).not.toContain("note number 0.");
		expect(text).toContain("note number 1.");
	});
});

describe("adding a note", () => {
	it("shows what was typed as text, with its line breaks", async () => {
		const { record, fingerprint } = await setup();
		const { incidentId } = await record();
		const added = await note(incidentId, "  <script>alert(1)</script>\r\nhttps://x.test **b**  ");
		expect(added.status).toBe(303);
		expect(added.location).toBe(`/admin/alerts/${incidentId}?notice=noted`);
		const [, saved] = await history(fingerprint);
		expect(saved.body).toBe("<script>alert(1)</script>\nhttps://x.test **b**");
		const text = (await call("GET", added.location as string)).text;
		expect(text).toContain("Note added.");
		expect(text).toContain(
			'<p class="said">&lt;script&gt;alert(1)&lt;/script&gt;\nhttps://x.test **b**</p>'
		);
		expect(text).not.toContain("<script>alert");
		expect(text).toMatch(/\.said \{ white-space: pre-wrap; \}/);
	});

	it("saves 2,000 characters of any language", async () => {
		const { record, fingerprint } = await setup();
		const { incidentId } = await record();
		for (const text of ["x".repeat(2000), "語".repeat(2000), `${"a\r\n".repeat(999)}bc`]) {
			expect((await note(incidentId, text)).status).toBe(303);
		}
		expect((await history(fingerprint)).slice(1).map((row) => row.body?.length)).toEqual([
			2000, 2000, 2000,
		]);
	});

	it.each([
		["x".repeat(2001), "A note can be at most 2,000 characters."],
		[" \r\n ", "Write the note first."],
	])("refuses a bad note and keeps what was typed", async (typed, problem) => {
		const { record, fingerprint } = await setup();
		const { incidentId } = await record();
		const refused = await note(incidentId, typed);
		expect(refused.status).toBe(400);
		expect(refused.text).toContain(
			`<p class="err" id="note-error"><strong>Error:</strong> ${problem}`
		);
		expect(refused.text).toContain(`aria-invalid="true">\n${typed}</textarea>`);
		expect(await kinds(fingerprint)).toEqual(["open"]);
	});

	it("is offered on a resolved alert", async () => {
		const { stub, record, fingerprint } = await setup();
		const { incidentId } = await record();
		await stub.resolve("sam@x.test");
		expect(await page(incidentId)).toContain(
			`action="/admin/alerts/${incidentId}/note?state=resolved"`
		);
		expect((await note(incidentId, "fixed")).status).toBe(303);
		expect(await kinds(fingerprint)).toEqual(["open", "note"]);
	});

	it("records who in the audit log, but not the text", async () => {
		const { record } = await setup();
		const { incidentId } = await record();
		await note(incidentId, "the password is hunter2");
		const { results } = await env.DB.prepare("SELECT * FROM audit_log WHERE target = ?")
			.bind(incidentId)
			.all();
		expect(results).toMatchObject([
			{ actor: "admin@x.test", action: "incident.note", detail_json: "{}" },
		]);
		expect(JSON.stringify(results)).not.toContain("hunter2");
		expect(timeline(await page(incidentId))).toHaveLength(2);
	});

	it("finds no alert that has no page", async () => {
		expect((await note("nothing", "x")).status).toBe(404);
	});

	it("says a note lost to signing in again wasn't saved", async () => {
		const { record } = await setup();
		const { incidentId } = await record();
		const back = await call("GET", `/admin/alerts/${incidentId}/note`);
		expect(back.status).toBe(303);
		expect((await call("GET", back.location as string)).text).toContain(
			"Your note wasn&#39;t saved. Write it again and add it."
		);
	});
});

describe("deleting an app", () => {
	it("removes its alerts' history, and no other app's", async () => {
		await seedService("doomed");
		const gone = await setup({ service: "doomed" });
		const kept = await setup();
		const { incidentId } = await gone.record();
		await note(incidentId, "going");
		await kept.record();
		const ctx: ServiceCtx = { env, orgId: "default", actor: "a", access: "full" };
		const remove = operations.find((operation) => operation.name === "service.delete");
		await runOperation(remove as NonNullable<typeof remove>, ctx, { serviceId: "doomed" });
		const { results } = await env.DB.prepare(
			"SELECT kind FROM incident_history WHERE org_id = 'default' AND incident_id = ?"
		)
			.bind(incidentId)
			.all();
		expect(results).toEqual([]);
		expect(await kinds(kept.fingerprint)).toEqual(["open"]);
	});
});
