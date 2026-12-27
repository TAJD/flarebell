// What the API gives a key, and what it lets one change.

import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { ErrorInfo } from "@flarebell/shared";
import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import { alertOperations, operations, runOperation } from "../src/admin/operations";
import type { Env } from "../src/env";
import { incidentName, type Version } from "../src/incident-types";
import worker from "../src/index";
import { DEFAULT_RULE } from "../src/rules-cache";
import { createKey } from "../src/services/api-keys";
import type { ServiceCtx } from "../src/services/context";
import { getAlert } from "../src/services/incidents";
import { runDue, seedService } from "./helpers";

const ORIGIN = "https://flarebell.test";
const RECIPIENT = "recipient-marker@example.com";
const PERSON = "person-marker@example.com";

const person: ServiceCtx = { env, orgId: "default", actor: PERSON, access: "full" };

// biome-ignore lint/suspicious/noExplicitAny: an answer is whatever JSON came back.
type Body = Record<string, any>;

async function call(key: string, method: string, path: string, body?: unknown, using: Env = env) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}/api/v1${path}`, {
			method,
			headers: { Authorization: `Bearer ${key}` },
			body: body === undefined || typeof body === "string" ? body : JSON.stringify(body),
		}),
		using,
		ctx
	);
	await waitOnExecutionContext(ctx);
	const text = await res.text();
	return { status: res.status, text, body: JSON.parse(text) as Body };
}

let nextKey = 0;

async function keyFor(apps: string[], actions: ("ack" | "note" | "resolve" | "mute")[]) {
	const name = `agent ${nextKey++}`;
	const { key } = await createKey(person, { name, apps, actions });
	return { key, name };
}

const everything = (apps = ["app-a"]) => keyFor(apps, ["ack", "note", "resolve", "mute"]);

const stubFor = (app: string, fingerprint: string) =>
	env.INCIDENT.getByName(incidentName("default", app, "production", fingerprint));

let nextAlert = 0;

async function alert(app = "app-a", error?: ErrorInfo, version?: Version): Promise<string> {
	const fingerprint = `fp-${nextAlert++}`;
	const stub = stubFor(app, fingerprint);
	const { incidentId } = await stub.record({
		incident: {
			orgId: "default",
			serviceId: app,
			serviceName: app,
			environment: "production",
			fingerprint,
			appFingerprint: `theirs-${fingerprint}`,
			title: "TypeError in GET /orders/:id",
		},
		rule: { ...DEFAULT_RULE, count: 1 },
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000), error, version }],
	});
	await runDue(stub);
	return incidentId;
}

const shareMessages = (on: boolean) =>
	env.DB.prepare("UPDATE services SET share_messages = ?").bind(Number(on)).run();

const ERROR: ErrorInfo = {
	name: "TypeError",
	message: "message-marker\n    at message-frame (src/not-code.ts:1:1)",
	stack: [
		"TypeError: message-marker",
		"    at message-frame (src/not-code.ts:1:1)",
		"stack-marker",
		"    at total (src/orders.ts:42:18)",
		"    at handle (src/index.ts:7:3)",
	].join("\n"),
};

beforeAll(async () => {
	await seedService("app-a");
	await seedService("app-b");
});

beforeEach(async () => {
	await env.DB.batch(
		["api_keys", "audit_log", "incident_history", "notifications", "incidents"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`)
		)
	);
	await shareMessages(false);
});

describe("reading alerts", () => {
	it("gives one alert field by field, without the error message", async () => {
		const id = await alert("app-a", ERROR);
		const { key } = await everything();

		const { status, body } = await call(key, "GET", `/alerts/${id}`);

		expect(status).toBe(200);
		const time = expect.stringMatching(/^\d{4}-\d\d-\d\dT/);
		expect(body).toEqual({
			id,
			url: expect.stringContaining(`/admin/alerts/${id}`),
			title: "TypeError in GET /orders/:id",
			status: "open",
			kind: "request",
			app: { id: "app-a", name: "app-a" },
			environment: "production",
			fingerprint: expect.stringMatching(/^theirs-/),
			count: 1,
			opened_at: time,
			first_seen_at: time,
			last_seen_at: time,
			first_seen_version: null,
			new_in_version: null,
			muted_until: null,
			acknowledged_by: null,
			notes: [],
			error: {
				name: "TypeError",
				frames: ["at total (src/orders.ts:42:18)", "at handle (src/index.ts:7:3)"],
			},
		});
	});

	it("gives the message when the app allows it, and in the list the start of it", async () => {
		const long = { name: "Error", message: "x".repeat(300) };
		const id = await alert("app-a", long);
		const { key } = await everything();
		await shareMessages(true);

		const one = await call(key, "GET", `/alerts/${id}`);
		const list = await call(key, "GET", "/alerts");

		expect(one.body.error.message).toBe(long.message);
		expect(list.body.alerts[0].error).toEqual({
			name: "Error",
			message: "x".repeat(200),
			untrusted: true,
		});
		expect(one.body.error.untrusted).toBe(true);
		expect(list.body.alerts[0].opened_at).toBe(one.body.opened_at);
	});

	it("gives no frames for a message cut at intake, as its lines can't be told apart", async () => {
		const id = await alert("app-a", {
			name: "Error",
			message: "y".repeat(2048),
			stack: "Error: y\n    at total (src/orders.ts:42:18)",
		});
		const { key } = await everything();

		expect((await call(key, "GET", `/alerts/${id}`)).body.error.frames).toEqual([]);
	});

	it("names the version by its tag, in the list too", async () => {
		const id = await alert("app-a", undefined, { id: "v-1", tag: "1.2.0" });
		await env.DB.prepare(
			`INSERT INTO deployments (org_id, service_id, environment, version_id, tag, first_seen_at)
			VALUES ('default', 'app-a', 'production', 'v-1', '1.2.0', 1)`
		).run();
		const { key } = await everything();

		expect((await call(key, "GET", `/alerts/${id}`)).body.first_seen_version).toBe("1.2.0");
		expect((await call(key, "GET", "/alerts")).body.alerts[0].first_seen_version).toBe("1.2.0");
	});

	it("gives at most 20 frames", async () => {
		const frames = Array.from({ length: 30 }, (_, i) => `    at f${i} (src/a.ts:${i}:1)`);
		const id = await alert("app-a", {
			name: "Error",
			message: "deep",
			stack: ["Error: deep", ...frames].join("\n"),
		});
		const { key } = await everything();

		const found = (await call(key, "GET", `/alerts/${id}`)).body.error.frames;

		expect(found).toHaveLength(20);
		expect(found[0]).toBe("at f0 (src/a.ts:0:1)");
	});

	it("never gives who was emailed, a person's address, the stack or a withheld message", async () => {
		const id = await alert("app-a", ERROR);
		await env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
			VALUES ('n', 'default', ?, 'm', ?, 'open', 'sent', 1)`
		)
			.bind(id, RECIPIENT)
			.run();
		await runOperation(alertOperations.ack, person, { alertId: id });
		await runOperation(alertOperations.note, person, { alertId: id, text: "Looking" });
		const { key } = await everything();

		const answers = [
			await call(key, "GET", `/alerts/${id}`),
			await call(key, "GET", "/alerts?status=acknowledged"),
			await call(key, "POST", `/alerts/${id}/notes`, { text: "Mine too" }),
			await call(key, "POST", `/alerts/${id}/resolve`),
		];

		for (const { status, text } of answers) {
			expect(status).toBe(200);
			for (const marker of [RECIPIENT, PERSON, "stack-marker", "message-marker", "not-code"]) {
				expect(text).not.toContain(marker);
			}
		}
		expect(answers[0].body.acknowledged_by).toEqual({ kind: "person" });
		expect(answers[1].body.alerts[0].acknowledged_by).toEqual({ kind: "person" });
		expect(answers[2].body.notes.map((n: Body) => [n.by.kind, n.text])).toEqual([
			["person", "Looking"],
			["key", "Mine too"],
		]);
	});

	it("lists each status, for the key's apps, with the total", async () => {
		const open = await alert("app-a");
		const acked = await alert("app-a");
		const resolved = await alert("app-a");
		const muted = await alert("app-a");
		const other = await alert("app-b");
		await runOperation(alertOperations.ack, person, { alertId: acked });
		await runOperation(alertOperations.resolve, person, { alertId: resolved });
		await runOperation(alertOperations.mute, person, { alertId: muted, for: "unmuted" });
		const { key } = await everything();
		const listed = async (query: string) => {
			const { body } = await call(key, "GET", `/alerts${query}`);
			expect(body.total).toBe(body.alerts.length);
			return body.alerts.map((a: Body) => a.id);
		};

		expect(await listed("")).toEqual([open]);
		expect(await listed("?status=acknowledged")).toEqual([acked]);
		expect(await listed("?status=resolved")).toEqual([resolved]);
		expect(await listed("?status=muted")).toEqual([muted]);
		expect(await listed("?app=app-a")).toEqual([open]);
		expect(await listed("?app=app-b")).toEqual([]);
		const { body } = await call(key, "GET", "/alerts?status=muted");
		expect(body.alerts[0].muted_until).toBe("9999-12-31T23:59:59.000Z");
		const both = await everything(["app-a", "app-b"]);
		const all = await call(both.key, "GET", "/alerts?app=app-b");
		expect(all.body.alerts.map((a: Body) => a.id)).toEqual([other]);
	});

	it("lists the latest 50, and counts them all", async () => {
		await env.DB.batch(
			Array.from({ length: 51 }, (_, i) =>
				env.DB.prepare(
					`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
						count, first_seen_at, last_seen_at, updated_at)
					VALUES (?1, 'default', 'app-a', 'production', ?1, 'Old', 'open', 1, 1, ?2, 1)`
				).bind(`old-${i}`, 1000 + i)
			)
		);
		const { key } = await everything();

		const { body } = await call(key, "GET", "/alerts");

		expect(body.total).toBe(51);
		expect(body.alerts).toHaveLength(50);
		// Saved before the upgrade, so neither is known.
		expect(body.alerts[0]).toMatchObject({ id: "old-50", opened_at: null, error: null });
	});

	it("gives D1's values for an alert whose object holds nothing", async () => {
		await env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
				count, first_seen_at, last_seen_at, updated_at, error_name, error_message, opened_at)
			VALUES ('gone', 'default', 'app-a', 'production', 'gone', 'Old', 'open', 3, 1, 2, 1,
				'RangeError', 'kept', 1)`
		).run();
		await shareMessages(true);
		const { key } = await everything();

		const { body } = await call(key, "GET", "/alerts/gone");

		expect(body).toMatchObject({
			count: 3,
			opened_at: "1970-01-01T00:00:01.000Z",
			error: { name: "RangeError", message: "kept", untrusted: true, frames: [] },
		});
	});

	it.each(["?status=all", "?state=open"])("refuses the query %s", async (query) => {
		const { key } = await everything();
		expect((await call(key, "GET", `/alerts${query}`)).status).toBe(400);
	});
});

describe("changing alerts", () => {
	const CHANGES: [string, unknown?][] = [
		["acknowledge"],
		["resolve"],
		["undo-resolve"],
		["mute", { for: "1h" }],
		["unmute"],
		["notes", { text: "Hello" }],
	];

	const audited = async () =>
		(
			await env.DB.prepare(
				"SELECT actor, action FROM audit_log WHERE action LIKE 'incident.%'"
			).all()
		).results;

	it("has a route for every operation a key can be given", () => {
		const routes = operations.flatMap((operation) => operation.api ?? []);
		expect(routes).toHaveLength(operations.filter((operation) => operation.forKeys).length);
		expect(routes).toHaveLength(CHANGES.length + 2);
	});

	it("answers with the alert as it is afterwards, done by the key", async () => {
		const id = await alert();
		const { key, name } = await everything();
		const post = (change: string, body?: unknown) =>
			call(key, "POST", `/alerts/${id}/${change}`, body);

		expect((await post("acknowledge")).body).toMatchObject({
			status: "acknowledged",
			acknowledged_by: { kind: "key", name },
		});
		expect((await post("resolve")).body).toMatchObject({
			status: "resolved",
			acknowledged_by: null,
		});
		expect((await post("undo-resolve")).body.status).toBe("acknowledged");
		expect((await post("mute", { for: "1h" })).body.muted_until).not.toBeNull();
		expect((await post("unmute")).body.muted_until).toBeNull();
		expect((await post("notes", { text: "Hello" })).body.notes).toMatchObject([
			{ by: { kind: "key", name }, text: "Hello" },
		]);
		expect((await audited()).map((row) => row.actor)).toEqual(Array(6).fill(`key:${name}`));
	});

	it("still says who has an alert after more changes than its page lists", async () => {
		const id = await alert();
		const { key, name } = await everything();
		await call(key, "POST", `/alerts/${id}/acknowledge`);
		for (let i = 0; i < 25; i++) {
			await runOperation(alertOperations.mute, person, { alertId: id, for: "1h" });
			await runOperation(alertOperations.unmute, person, { alertId: id });
		}

		const { body } = await call(key, "GET", `/alerts/${id}`);

		expect(body.acknowledged_by).toEqual({ kind: "key", name });
		const page = await getAlert(person, id);
		expect(page.current?.ackedBy).toBe(`key:${name}`);
	});

	it("says who has an alert whose object holds nothing, however old the acknowledgement", async () => {
		const audit = (action: string, at: number, actor: string) =>
			env.DB.prepare(
				`INSERT INTO audit_log (id, org_id, actor, action, target, at)
				VALUES (?, 'default', ?, ?, 'held', ?)`
			).bind(crypto.randomUUID(), actor, action, at);
		await env.DB.batch([
			env.DB.prepare(
				`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
					count, first_seen_at, last_seen_at, updated_at)
				VALUES ('held', 'default', 'app-a', 'production', 'held', 'Old', 'acked', 1, 1, 2, 1)`
			),
			audit("incident.ack", 1, "key:sweeper"),
			...Array.from({ length: 50 }, (_, i) => audit("incident.mute", 2 + i, PERSON)),
		]);
		const { key } = await everything();

		const { body } = await call(key, "GET", "/alerts/held");

		expect(body.acknowledged_by).toEqual({ kind: "key", name: "sweeper" });
	});

	it("says 409 when nothing changes, so that two can't both take an alert", async () => {
		const id = await alert();
		const first = await everything();
		const second = await everything();

		expect((await call(first.key, "POST", `/alerts/${id}/acknowledge`)).status).toBe(200);
		expect((await call(second.key, "POST", `/alerts/${id}/acknowledge`)).status).toBe(409);
		expect((await call(second.key, "POST", `/alerts/${id}/unmute`)).status).toBe(409);
		expect(await audited()).toHaveLength(1);
	});

	it("can't see or change another app's alert, told apart from one there isn't by nothing", async () => {
		const theirs = await alert("app-b");
		const { key } = await everything();

		for (const id of [theirs, "nothing"]) {
			const answers = [await call(key, "GET", `/alerts/${id}`)];
			for (const [change, body] of CHANGES) {
				answers.push(await call(key, "POST", `/alerts/${id}/${change}`, body));
			}
			for (const answer of answers) {
				expect([answer.status, answer.text]).toEqual([404, '{"error":"Alert not found"}']);
			}
		}
		expect(await audited()).toEqual([]);
	});

	it("is refused each change the key wasn't given", async () => {
		const id = await alert();
		const { key } = await keyFor(["app-a"], []);

		for (const [change, body] of CHANGES) {
			const answer = await call(key, "POST", `/alerts/${id}/${change}`, body);
			expect(answer.status, change).toBe(403);
		}
		expect((await call(key, "GET", `/alerts/${id}`)).status).toBe(200);
		expect(await audited()).toEqual([]);
	});

	it.each([
		["mute", { for: "1y" }],
		["mute", undefined],
		["notes", { text: "" }],
		["notes", "not json"],
		["notes", [1]],
		["notes", { text: "x".repeat(20_000) }],
		["acknowledge", { extra: true }],
	])("refuses %s with a bad body", async (change, body) => {
		const id = await alert();
		const { key } = await everything();

		expect((await call(key, "POST", `/alerts/${id}/${change}`, body)).status).toBe(400);
		expect(await audited()).toEqual([]);
	});

	it("takes the alert from the path, whatever the body says", async () => {
		const mine = await alert();
		const theirs = await alert("app-b");
		const { key } = await everything();

		const answer = await call(key, "POST", `/alerts/${mine}/acknowledge`, { alertId: theirs });

		expect(answer.body.id).toBe(mine);
	});
});
