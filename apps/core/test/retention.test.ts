import { createScheduledController, env, runInDurableObject } from "cloudflare:test";
import { type ErrorEventInput, ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { Env } from "../src/env";
import { incidentName } from "../src/incident-types";
import worker from "../src/index";
import { cleanUp } from "../src/services/retention";
import { emails, notifications, seedMember, seedService, tomorrowAt } from "./helpers";

const DAY = 24 * 60 * 60;
/** 03:00 UTC, when the clean-up runs. A day further on, as some tests act the day before it. */
const NIGHT = tomorrowAt(3) + DAY;
const ALERT_CUT = NIGHT - 180 * DAY;
const AUDIT_CUT = NIGHT - 365 * DAY;

const used: DurableObjectStub[] = [];
const objectFor = (fingerprint: string) => {
	const name = incidentName("default", "svc", "production", fingerprint);
	const stub = env.INCIDENT.getByName(name);
	used.push(stub);
	return stub;
};

const run = (testEnv: Env = env, at = NIGHT) => cleanUp(testEnv, at * 1000);

interface Old {
	state?: string;
	lastSeenAt?: number;
}

async function alert(id: string, { state = "resolved", lastSeenAt = ALERT_CUT - 1 }: Old = {}) {
	await env.DB.batch([
		env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
				count, first_seen_at, last_seen_at, updated_at)
			VALUES (?1, 'default', 'svc', 'production', ?1, 't', ?2, 1, ?3, ?3, ?3)`
		).bind(id, state, lastSeenAt),
		sentRow(`email-${id}`, { incidentId: id }),
		env.DB.prepare(
			`INSERT INTO incident_history (id, org_id, incident_id, kind, actor, body, at)
			VALUES (?1, 'default', ?2, 'note', 'a@x.test', 'n', 1)`
		).bind(`note-${id}`, id),
	]);
}

function sentRow(
	id: string,
	{
		incidentId = null as string | null,
		status = "sent",
		sentAt = ALERT_CUT - 1,
		missedSince = null as number | null,
		summaryId = null as string | null,
	} = {}
) {
	return env.DB.prepare(
		`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition,
			status, sent_at, missed_since, summary_id)
		VALUES (?1, 'default', ?2, ?1, 'a@x.test', 'open', ?3, ?4, ?5, ?6)`
	).bind(id, incidentId, status, sentAt, missedSince, summaryId);
}

const audit = (id: string, at: number) =>
	env.DB.prepare(
		"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES (?, 'default', 'a', 'team.create', 't', ?)"
	)
		.bind(id, at)
		.run();

const ids = async (table: "incidents" | "notifications" | "audit_log" | "incident_history") =>
	(await env.DB.prepare(`SELECT id FROM ${table} ORDER BY id`).all<{ id: string }>()).results.map(
		(r) => r.id
	);

/** The real objects, apart from one that can't be reached. */
function brokenFor(fingerprint: string): Env {
	const INCIDENT = {
		getByName: (name: string) =>
			name.endsWith(`:${fingerprint}`)
				? { expire: () => Promise.reject(new Error("object unavailable")) }
				: env.INCIDENT.getByName(name),
	} as unknown as Env["INCIDENT"];
	return { ...env, INCIDENT };
}

beforeAll(async () => {
	await seedService();
	await seedMember("a@x.test");
});
beforeEach(async () => {
	await env.DB.batch(
		["notifications", "incidents", "audit_log", "incident_history"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`)
		)
	);
	await emails.reset();
	await notifications.reset();
});
afterEach(async () => {
	// An object left with an alert would write its row again during a later test.
	for (const stub of used.splice(0)) {
		await runInDurableObject(stub, async (_, state) => {
			state.storage.kv.delete("incident");
			await state.storage.deleteAlarm();
		});
	}
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("old alerts", () => {
	it("go with their emails when resolved or expired and last seen before the cut-off", async () => {
		await alert("resolved");
		await alert("expired", { state: "expired" });
		await alert("on-the-cut-off", { lastSeenAt: ALERT_CUT });
		for (const state of ["open", "acked", "regressed", "observing"]) {
			await alert(state, { state, lastSeenAt: 1 });
		}
		await run();
		const kept = ["acked", "observing", "on-the-cut-off", "open", "regressed"];
		expect(await ids("incidents")).toEqual(kept);
		expect(await ids("notifications")).toEqual(kept.map((id) => `email-${id}`));
		expect(await ids("incident_history")).toEqual(kept.map((id) => `note-${id}`));
	});

	it.each([
		["yesterday", NIGHT - DAY, ["r"]],
		["on the cut-off", ALERT_CUT, ["r"]],
		["before the cut-off", ALERT_CUT - 1, []],
	])("count from a resolve %s, however long ago last seen", async (_, resolvedAt, left) => {
		await alert("r", { lastSeenAt: 1 });
		await env.DB.prepare("UPDATE incidents SET resolved_at = ?").bind(resolvedAt).run();
		await run();
		expect(await ids("incidents")).toEqual(left);
		expect(await ids("notifications")).toEqual(left.map((id) => `email-${id}`));
	});

	it("go 25 a run, oldest first", async () => {
		for (let i = 10; i < 36; i++) await alert(`a${i}`, { lastSeenAt: ALERT_CUT - 100 + i });
		await run();
		expect(await ids("incidents")).toEqual(["a35"]);
		await run(env, NIGHT + 300);
		expect(await ids("incidents")).toEqual([]);
	});

	it("leave the others to go when one can't be asked, and tell the operator once", async () => {
		await alert("broken", { lastSeenAt: 1 });
		await alert("broken-too", { lastSeenAt: 2 });
		await alert("fine");
		await audit("old", AUDIT_CUT - 1);
		await run(brokenFor("broken"));
		expect(await ids("incidents")).toEqual(["broken"]);
		expect(await ids("audit_log")).toEqual([]);
		expect((await emails.sent()).map((m) => m.to)).toEqual(["operator@flarebell.test"]);
	});

	it("are left to the next run when the database fails", async () => {
		const DB = {
			prepare: () => {
				throw new Error("database unavailable");
			},
		} as unknown as D1Database;
		await expect(run({ ...env, DB })).resolves.toBeUndefined();
		expect(await emails.sent()).toHaveLength(1);
	});
});

describe("an alert whose object knows better", () => {
	const RULE = {
		count: 1,
		windowMin: 5,
		cooldownMin: 30,
		resolveAfterMin: 60,
		hourlyCap: 20,
		enabled: true,
	};

	async function seen(print: string, at: number) {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(at * 1000);
		const stub = objectFor(print);
		const record = (timestamp: number) =>
			stub.record({
				incident: {
					orgId: "default",
					serviceId: "svc",
					serviceName: "svc",
					environment: "production",
					fingerprint: print,
					title: "t",
				},
				rule: RULE,
				muted: false,
				events: [{ count: 1, timestamp, error: { name: "Error", message: "boom" } }],
			});
		await record(at);
		return { stub, record };
	}

	const row = (print: string) =>
		env.DB.prepare("SELECT state, last_seen_at FROM incidents WHERE fingerprint = ?")
			.bind(print)
			.first<{ state: string; last_seen_at: number }>();

	it("is forgotten entirely when it agrees", async () => {
		const { stub } = await seen("agrees", ALERT_CUT - DAY);
		await stub.resolve();
		await run();
		expect(await row("agrees")).toBeNull();
		await runInDurableObject(stub, async (_, state) => {
			expect([...state.storage.kv.list()]).toEqual([]);
			expect(state.storage.sql.exec("SELECT * FROM buckets").toArray()).toEqual([]);
			expect(state.storage.sql.exec("SELECT * FROM outbox").toArray()).toEqual([]);
			expect(await state.storage.getAlarm()).toBeNull();
		});
	});

	it("is kept and brought up to date when seen since the cut-off", async () => {
		const { stub, record } = await seen("seen-since", ALERT_CUT - DAY);
		await stub.resolve();
		// A few more errors, too soon after to be counted, don't reach D1 by themselves.
		await record(ALERT_CUT - DAY - 1);
		vi.setSystemTime((ALERT_CUT + DAY) * 1000);
		await record(ALERT_CUT + DAY);
		await env.DB.prepare("UPDATE incidents SET state = 'resolved', last_seen_at = 1").run();
		await run();
		expect((await row("seen-since"))?.last_seen_at).toBeGreaterThan(ALERT_CUT);
	});

	it.each([
		["open", "open-again"],
		["observing", "observing-again"],
	])("is kept when it is %s", async (state, print) => {
		const { stub } = await seen(print, ALERT_CUT - DAY);
		if (state === "observing") {
			await runInDurableObject(stub, (_, s) => {
				s.storage.kv.put("incident", { ...s.storage.kv.get<object>("incident"), state });
			});
		}
		await env.DB.prepare("UPDATE incidents SET state = 'resolved'").run();
		await run();
		expect((await row(print))?.state).toBe(state);
	});

	it("is kept when resolved since the cut-off, and D1 learns when", async () => {
		const { stub } = await seen("resolved-since", ALERT_CUT - DAY);
		vi.setSystemTime((NIGHT - DAY) * 1000);
		await stub.resolve();
		await env.DB.prepare("UPDATE incidents SET resolved_at = NULL").run();
		await run();
		expect(
			await env.DB.prepare("SELECT resolved_at FROM incidents WHERE fingerprint = ?")
				.bind("resolved-since")
				.first()
		).toEqual({ resolved_at: NIGHT - DAY });
	});

	it("goes by last seen when resolved before the upgrade", async () => {
		const { stub } = await seen("resolved-before", ALERT_CUT - DAY);
		vi.setSystemTime((NIGHT - DAY) * 1000);
		await stub.resolve();
		await runInDurableObject(stub, (_, state) => {
			const { resolvedBy, ...old } = state.storage.kv.get<Record<string, unknown>>(
				"incident"
			) as Record<string, unknown>;
			state.storage.kv.put("incident", old);
		});
		await env.DB.prepare("UPDATE incidents SET resolved_at = NULL").run();
		await run();
		expect(await row("resolved-before")).toBeNull();
	});

	it("goes when it holds nothing", async () => {
		await alert("holds-nothing");
		await run();
		expect(await ids("incidents")).toEqual([]);
	});

	it("opens as new when the same error returns", async () => {
		vi.spyOn(Math, "random").mockReturnValue(0.5);
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime((ALERT_CUT - DAY) * 1000);
		const event = (input: Partial<ErrorEventInput> = {}) =>
			ErrorEventSchema.parse({
				service: "svc",
				method: "GET",
				status: 500,
				route: "/returns",
				error: { name: "TypeError", message: "boom" },
				timestamp: Math.floor(Date.now() / 1000),
				...input,
			});
		const consume = () =>
			recordEvents(
				env,
				Array.from({ length: 5 }, () => event())
			);
		await consume();
		const print = await fingerprint(event());
		const stub = objectFor(print);
		await stub.resolve();
		const first = (await notifications.sent())[0];

		vi.setSystemTime(NIGHT * 1000);
		await run();
		expect(await row(print)).toBeNull();

		await notifications.reset();
		await consume();
		const [again] = await notifications.sent();
		expect(again.transition).toBe("open");
		expect(again.incident.id).not.toBe(first.incident.id);
	});
});

describe("emails about no one alert", () => {
	it("go by when they were sent, unless still waiting to go out", async () => {
		await env.DB.batch([
			sentRow("old"),
			sentRow("on-the-cut-off", { sentAt: ALERT_CUT }),
			sentRow("waiting-summary", { status: "capped" }),
			sentRow("waiting-catch-up", { status: "failed", missedSince: ALERT_CUT - 1 }),
			sentRow("summarised", { status: "capped", summaryId: "s" }),
		]);
		await run();
		expect(await ids("notifications")).toEqual([
			"on-the-cut-off",
			"waiting-catch-up",
			"waiting-summary",
		]);
	});
});

describe("audit log entries", () => {
	it("go when older than the setting, 1,000 a run", async () => {
		// Each run has a later cut-off, so this one is a day clear of it.
		await audit("kept", AUDIT_CUT + DAY);
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
			INSERT INTO audit_log (id, org_id, actor, action, target, at)
			SELECT 'old-' || i, 'default', 'a', 'team.create', 't', ?1 FROM n`
		)
			.bind(AUDIT_CUT - 1)
			.run();
		await run();
		expect(await ids("audit_log")).toHaveLength(2);
		await run(env, NIGHT + 300);
		expect(await ids("audit_log")).toEqual(["kept"]);
	});
});

describe("the settings", () => {
	let hour = 0;
	const settings = (incidents?: string, audits?: string) => ({
		...env,
		INCIDENT_RETENTION_DAYS: incidents,
		AUDIT_RETENTION_DAYS: audits,
	});

	it.each([
		["30", "30"],
		["3653", "3653"],
		["", ""],
	])("accept %j and %j", async (incidents, audits) => {
		const days = (value: string, unset: number) => (value === "" ? unset : Number(value)) * DAY;
		await alert("gone", { lastSeenAt: NIGHT - days(incidents, 180) - 1 });
		await alert("kept", { lastSeenAt: NIGHT - days(incidents, 180) });
		await audit("gone", NIGHT - days(audits, 365) - 1);
		await audit("kept", NIGHT - days(audits, 365));
		await run(settings(incidents, audits));
		expect(await ids("incidents")).toEqual(["kept"]);
		expect(await ids("audit_log")).toEqual(["kept"]);
	});

	it.each([
		["29", undefined],
		["3654", undefined],
		[undefined, "90.5"],
		[undefined, "a year"],
		["-30", "365"],
	])("delete nothing with %j and %j, and tell the operator once", async (incidents, audits) => {
		vi.useFakeTimers({ toFake: ["Date"] });
		// The operator isn't told the same thing twice in 10 minutes, so each case gets its own hour.
		vi.setSystemTime(Date.now() + ++hour * 60 * 60 * 1000);
		await alert("old", { lastSeenAt: 1 });
		await audit("old", 1);
		for (const minute of [5, 55]) await run(settings(incidents, audits), NIGHT + minute * 60);
		expect(await emails.sent()).toEqual([]);
		await run(settings(incidents, audits));
		expect(await ids("incidents")).toEqual(["old"]);
		expect(await ids("audit_log")).toEqual(["old"]);
		const sent = await emails.sent();
		expect(sent).toHaveLength(1);
		expect(sent[0].text).toContain("Nothing is deleted until it is fixed");
	});
});

describe("the cron", () => {
	const scheduled = (at: number, testEnv: Env = env) =>
		worker.scheduled(createScheduledController({ scheduledTime: at * 1000 }), testEnv);

	it.each([
		[NIGHT - 1, ["old"]],
		[NIGHT, []],
		[NIGHT + 3599, []],
		[NIGHT + 3600, ["old"]],
	])("cleans up only between 03:00 and 03:59 UTC (%i)", async (at, left) => {
		await alert("old", { lastSeenAt: 1 });
		await scheduled(at);
		expect(await ids("incidents")).toEqual(left);
	});

	it("cleans up when the catch-up emails fail", async () => {
		await alert("old");
		let calls = 0;
		const DB = new Proxy(env.DB, {
			get(db, key) {
				if (key === "prepare" && calls++ === 0) {
					return () => {
						throw new Error("catch-up failed");
					};
				}
				const value = Reflect.get(db, key);
				return typeof value === "function" ? value.bind(db) : value;
			},
		});
		await expect(scheduled(NIGHT, { ...env, DB })).rejects.toThrow("catch-up failed");
		expect(await ids("incidents")).toEqual([]);
	});
});
