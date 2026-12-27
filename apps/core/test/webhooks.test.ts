// A team's webhooks: what is sent and when, what a failing address holds up, and what is shown of it.
// No test calls a real address: the outbound fetch is replaced.

import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { incidentName, type RecordInput, type RuleConfig } from "../src/incident-types";
import worker from "../src/index";
import { sign } from "../src/notifier/webhook";
import { ahead, emails, notifications, seedMember, seedService } from "./helpers";

const ORIGIN = "https://flarebell.test";
const ISSUER = "https://team.cloudflareaccess.com";
const PATH_MARKER = "PATHMARKER";
const QUERY_MARKER = "QUERYMARKER";
const RULE: RuleConfig = {
	count: 1,
	windowMin: 5,
	cooldownMin: 30,
	resolveAfterMin: 600,
	hourlyCap: 100,
	enabled: true,
};

interface Received {
	url: string;
	headers: Headers;
	body: string;
	redirect?: string;
}

/** Every request made to a webhook, and how each host answers: a status, unless given otherwise. */
const received: Received[] = [];
const answers = new Map<string, () => Promise<Response>>();
const answer = (host: string, status: number, headers?: HeadersInit) =>
	answers.set(host, async () => new Response("the body nobody reads", { status, headers }));
const toHost = (host: string) => received.filter((r) => new URL(r.url).host === host);
const typesTo = (host: string) => toHost(host).map((r) => JSON.parse(r.body).type as string);

let token: string;
let nextId = 0;
const seconds = () => Math.floor(Date.now() / 1000);
const advance = (by: number) => vi.setSystemTime(Date.now() + by * 1000);

async function call(method: string, path: string, body?: string, type?: string) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method,
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				...(type && { "Content-Type": type, Origin: ORIGIN }),
			},
			body,
			redirect: "manual",
		}),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}
const get = (path: string) => call("GET", path);
const form = (path: string, values: Record<string, string> = {}) =>
	call("POST", path, new URLSearchParams(values).toString(), "application/x-www-form-urlencoded");
const api = async (method: string, path: string, body?: unknown) => {
	const res = await call(
		method,
		`/admin${path}`,
		body === undefined ? undefined : JSON.stringify(body),
		body === undefined ? undefined : "application/json"
	);
	return { ...res, body: res.text ? JSON.parse(res.text) : null };
};

/** An app with a team of its own, and a webhook for each name given. */
async function app(...hooks: string[]) {
	const service = `hooked-${nextId++}`;
	await seedService(service);
	const added = [];
	for (const name of hooks) {
		const host = `${name}.${service}.example`;
		const res = await api("POST", `/teams/team-${service}/webhooks`, {
			name,
			url: `https://${host}/${PATH_MARKER}?token=${QUERY_MARKER}`,
		});
		expect(res.status).toBeLessThan(300);
		added.push({ id: res.body.id as string, secret: res.body.secret as string, host });
	}
	return { service, hooks: added };
}

async function alert(
	service: string,
	{ muted = false, ...rule }: Partial<RuleConfig> & { muted?: boolean } = {}
) {
	const fingerprint = `hook-${nextId++}`;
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
		rule: { ...RULE, ...rule },
		muted,
		events: [],
	};
	/** Records errors, without sending anything that is waiting for a webhook. */
	const record = (count = 1) =>
		stub.record({
			...input,
			events: [
				{ count, timestamp: seconds(), error: { name: "TypeError", message: "THE MESSAGE" } },
			],
		});
	return { stub, fingerprint, record };
}

/** Runs alarms until none is due, so that every address has had all it can take now. */
async function settle(stub: Awaited<ReturnType<typeof alert>>["stub"]) {
	for (;;) {
		const at = await runInDurableObject(stub, (_, state) => state.storage.getAlarm());
		if (at === null || at > Date.now()) return;
		await runDurableObjectAlarm(stub);
	}
}

const deliveries = async (service: string) =>
	(
		await env.DB.prepare(
			`SELECT d.* FROM webhook_deliveries d
			JOIN incidents i ON i.org_id = d.org_id AND i.id = d.incident_id
			WHERE d.org_id = 'default' AND i.service_id = ? ORDER BY d.rowid`
		)
			.bind(service)
			.all<{ webhook_name: string; type: string; status: string; error: string | null }>()
	).results;
const webhookRow = (id: string) =>
	env.DB.prepare("SELECT * FROM webhooks WHERE org_id = 'default' AND id = ?")
		.bind(id)
		.first<{ last_ok_at: number | null; last_error: string | null }>();
const waiting = (stub: Awaited<ReturnType<typeof alert>>["stub"]) =>
	runInDurableObject(stub, (_, state) => ({
		events: state.storage.sql.exec("SELECT * FROM events").toArray().length,
		sends: state.storage.sql.exec("SELECT * FROM sends").toArray().length,
	}));

async function expectSigned({ headers, body }: Received, secret: string) {
	const id = headers.get("webhook-id") as string;
	const timestamp = Number(headers.get("webhook-timestamp"));
	expect(timestamp).toBe(seconds());
	expect(headers.get("webhook-signature")).toBe(await sign(secret, id, timestamp, body));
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
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		const url = String(input);
		if (url === `${ISSUER}/cdn-cgi/access/certs`) return Response.json({ keys: [jwk] });
		received.push({
			url,
			headers: new Headers(init?.headers),
			body: String(init?.body),
			redirect: init?.redirect,
		});
		const given = answers.get(new URL(url).host);
		return given ? given() : new Response(null, { status: 204 });
	});
});
beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(ahead());
	received.length = 0;
	answers.clear();
	await notifications.reset();
	await emails.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("the signature", () => {
	it("matches the published Standard Webhooks example", async () => {
		const secret = "whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw";
		expect(
			await sign(secret, "msg_p5jXN8AQM9LWM0D4loKWxJek", 1614265330, '{"test": 2432232314}')
		).toBe("v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=");
	});
});

describe("what a webhook is sent", () => {
	it("gets each change of an alert once, signed, under its email's id", async () => {
		const { service, hooks } = await app("pager");
		await seedMember("dev@x.test", { service });
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		const [opened] = await notifications.sent();

		expect(typesTo(hooks[0].host)).toEqual(["alert.opened"]);
		expect(received[0].headers.get("webhook-id")).toBe(opened.id);
		expect(received[0].redirect).toBe("manual");
		expect(received[0].headers.get("content-type")).toBe("application/json");
		await expectSigned(received[0], hooks[0].secret);

		advance(60);
		await stub.ack("sam@x.test");
		await settle(stub);
		advance(60);
		await stub.resolve("sam@x.test");
		await settle(stub);
		advance(60);
		await stub.undoResolve();
		await settle(stub);
		expect(typesTo(hooks[0].host)).toEqual([
			"alert.opened",
			"alert.acknowledged",
			"alert.resolved",
			"alert.reopened",
		]);
		expect(new Set(received.map((r) => r.headers.get("webhook-id"))).size).toBe(4);
		expect(await deliveries(service)).toMatchObject(
			typesTo(hooks[0].host).map((type) => ({ type, status: "delivered", error: null }))
		);
		expect((await webhookRow(hooks[0].id))?.last_ok_at).toBe(seconds() - 0);
	});

	it("is the documented JSON, with no message and no one's address", async () => {
		const { service, hooks } = await app("pager");
		await seedMember("dev@x.test", { service });
		const { stub, record, fingerprint } = await alert(service);
		const at = seconds();
		const { incidentId } = await record();
		await settle(stub);
		const iso = new Date(at * 1000).toISOString();
		expect(JSON.parse(toHost(hooks[0].host)[0].body)).toEqual({
			type: "alert.opened",
			timestamp: iso,
			data: {
				version: 1,
				alert: {
					id: incidentId,
					url: `${ORIGIN}/admin/alerts/${incidentId}`,
					title: `Error ${fingerprint}`,
					status: "open",
					kind: "request",
					app: { id: service, name: service },
					environment: "production",
					fingerprint,
					count: 1,
					opened_at: iso,
					first_seen_at: iso,
					last_seen_at: iso,
					first_seen_version: null,
					new_in_version: null,
					error: { name: "TypeError" },
				},
			},
		});
	});

	it("carries the error's message only where the app's setting says so", async () => {
		const { service, hooks } = await app("pager");
		await env.DB.prepare("UPDATE services SET webhook_messages = 1 WHERE id = ?")
			.bind(service)
			.run();
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		expect(JSON.parse(toHost(hooks[0].host)[0].body).data.alert.error).toEqual({
			name: "TypeError",
			message: "THE MESSAGE",
		});
	});

	it("is told of an alert that keeps failing, stays open and resolves by itself", async () => {
		const { service, hooks } = await app("pager");
		const failing = await alert(service);
		await failing.record();
		await settle(failing.stub);
		advance(31 * 60);
		await failing.record();
		await settle(failing.stub);
		expect(typesTo(hooks[0].host)).toEqual(["alert.opened", "alert.still_failing"]);
		advance(600 * 60);
		await runDurableObjectAlarm(failing.stub);
		await settle(failing.stub);
		expect(typesTo(hooks[0].host).at(-1)).toBe("alert.resolved");

		received.length = 0;
		const quiet = await alert(service, { autoResolve: false });
		await quiet.record();
		await settle(quiet.stub);
		advance(24 * 60 * 60);
		await runDurableObjectAlarm(quiet.stub);
		await settle(quiet.stub);
		expect(typesTo(hooks[0].host)).toEqual(["alert.opened", "alert.still_open"]);
	});

	it("is told only of the end of a muted alert", async () => {
		const { service, hooks } = await app("pager");
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		await stub.mute(7 * 24 * 60 * 60);
		received.length = 0;
		advance(31 * 60);
		await record();
		await settle(stub);
		expect(received).toEqual([]);
		await stub.ack();
		await settle(stub);
		await stub.resolve();
		await settle(stub);
		await stub.undoResolve();
		await settle(stub);
		expect(typesTo(hooks[0].host)).toEqual(["alert.acknowledged", "alert.resolved"]);
	});

	it("drops an event still waiting when the alert is muted", async () => {
		const { service } = await app("pager");
		const { stub, record } = await alert(service);
		await record();
		await stub.mute(60 * 60);
		await settle(stub);
		expect(received).toEqual([]);
		expect(await waiting(stub)).toEqual({ events: 0, sends: 0 });
	});

	it("is told nothing from an environment that doesn't alert", async () => {
		const { service } = await app("pager");
		const { stub, record } = await alert(service, { muted: true });
		await record();
		await stub.ack();
		await stub.resolve();
		expect(await waiting(stub)).toEqual({ events: 0, sends: 0 });
		await settle(stub);
		expect(received).toEqual([]);
	});

	it("leaves nothing waiting for a team with no webhook", async () => {
		const { service } = await app();
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		expect(received).toEqual([]);
		expect(await waiting(stub)).toEqual({ events: 0, sends: 0 });
	});
});

describe("an address that fails", () => {
	it("is retried with the same id and body, in order, holding up no email and no other address", async () => {
		const { service, hooks } = await app("dead", "fine");
		const [dead, fine] = hooks;
		await seedMember("dev@x.test", { service });
		answer(dead.host, 500);
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		await stub.ack();
		await settle(stub);

		expect((await notifications.sent()).map((m) => m.transition)).toEqual(["open"]);
		expect(typesTo(fine.host)).toEqual(["alert.opened", "alert.acknowledged"]);
		expect(typesTo(dead.host)).toEqual(["alert.opened"]);
		expect((await webhookRow(dead.id))?.last_error).toBe("answered 500");
		expect((await deliveries(service)).find((d) => d.webhook_name === "dead")).toMatchObject({
			status: "retrying",
			error: "answered 500",
		});

		answer(dead.host, 200);
		advance(30);
		await settle(stub);
		const tries = toHost(dead.host);
		expect(typesTo(dead.host)).toEqual(["alert.opened", "alert.opened", "alert.acknowledged"]);
		expect(tries[1].headers.get("webhook-id")).toBe(tries[0].headers.get("webhook-id"));
		expect(tries[1].body).toBe(tries[0].body);
		expect(Number(tries[1].headers.get("webhook-timestamp"))).toBe(
			Number(tries[0].headers.get("webhook-timestamp")) + 30
		);
		await expectSigned(tries[1], dead.secret);
		expect(await webhookRow(dead.id)).toMatchObject({ last_error: null });
		expect((await deliveries(service)).filter((d) => d.webhook_name === "dead")).toMatchObject([
			{ type: "alert.opened", status: "delivered", error: null },
			{ type: "alert.acknowledged", status: "delivered", error: null },
		]);
	});

	it("that hangs holds up no other address, and no error being recorded", async () => {
		const { service, hooks } = await app("first", "second");
		let release = () => {};
		const held = new Promise<void>((done) => {
			release = done;
		});
		for (const { host } of hooks) {
			answers.set(host, () => held.then(() => new Response(null, { status: 204 })));
		}
		const { stub, record } = await alert(service);
		await record();
		const run = runDurableObjectAlarm(stub);
		// Each has had its request while neither has answered, whichever was tried first.
		await vi.waitUntil(() => received.length === 2);
		expect(await record()).toMatchObject({ state: "open" });
		await runInDurableObject(stub, () => release());
		await run;
	});

	it.each([
		[
			"a time out",
			() => Promise.reject(new DOMException("t", "TimeoutError")),
			"no answer within 15 seconds",
		],
		[
			"no connection",
			() => Promise.reject(new TypeError(`no route to ${PATH_MARKER}`)),
			"couldn't connect",
		],
		[
			"a redirect",
			async () =>
				new Response(null, { status: 302, headers: { Location: "https://elsewhere.example/" } }),
			"answered 302",
		],
	])("says in our own words what happened: %s", async (_, respond, error) => {
		const { service, hooks } = await app("pager");
		answers.set(hooks[0].host, respond);
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		expect((await deliveries(service))[0]).toMatchObject({ status: "retrying", error });
		expect(toHost("elsewhere.example")).toEqual([]);
	});

	it("tells the operator after six attempts, and is given up on after 24 hours", async () => {
		const { service, hooks } = await app("pager");
		answer(hooks[0].host, 503);
		const { stub, record } = await alert(service, { resolveAfterMin: 100_000 });
		await record();
		await settle(stub);
		await stub.ack();
		await settle(stub);
		const told = async () =>
			(await emails.sent()).filter((e) => e.subject.toLowerCase().includes("webhook"));
		for (let attempt = 2; attempt <= 6; attempt++) {
			expect(await told()).toEqual([]);
			advance(30 * 2 ** (attempt - 2));
			await settle(stub);
		}
		expect(toHost(hooks[0].host)).toHaveLength(6);
		const [email] = await told();
		expect(email.text).toContain("pager");
		expect(email.text).toContain(service);
		expect(email.text).toContain("answered 503");
		expect(email.text).not.toContain(PATH_MARKER);

		advance(24 * 60 * 60);
		answers.clear();
		answer(hooks[0].host, 503);
		await runDurableObjectAlarm(stub);
		expect((await deliveries(service))[0]).toMatchObject({ status: "failed" });
		await settle(stub);
		// The next event is then tried, and has been waiting for a day itself.
		expect((await deliveries(service))[1]).toMatchObject({
			type: "alert.acknowledged",
			status: "failed",
		});
	});

	it("gets nothing more once it has been removed", async () => {
		const { service, hooks } = await app("pager");
		answer(hooks[0].host, 500);
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		expect((await api("DELETE", `/teams/team-${service}/webhooks/${hooks[0].id}`)).status).toBe(
			204
		);
		received.length = 0;
		advance(30);
		await settle(stub);
		expect(received).toEqual([]);
		expect((await waiting(stub)).sends).toBe(0);
		// Its history stays, under its name.
		expect(await deliveries(service)).toMatchObject([{ webhook_name: "pager" }]);
	});
});

describe("managing webhooks", () => {
	it.each([
		["http://hooks.example/x", "https://"],
		["hooks.example/x", "https://"],
		["https://user:pass@hooks.example/x", "user name"],
		["https://flarebell.test/x", "own address"],
		["https://FLAREBELL.test./x", "own address"],
		[`https://hooks.example/${"a".repeat(2000)}`, "at most"],
	])("refuses %s", async (url, reason) => {
		const { service } = await app();
		const res = await api("POST", `/teams/team-${service}/webhooks`, { name: "no", url });
		expect(res.status).toBe(400);
		expect(res.text).toContain(reason);
		expect(res.text).not.toContain("hooks.example/x");
	});

	it("allows five a team, each with a name of its own", async () => {
		const { service } = await app("a", "b", "c", "d");
		const add = (name: string) =>
			api("POST", `/teams/team-${service}/webhooks`, { name, url: "https://x.example/" });
		expect((await add("a")).status).toBe(409);
		expect((await add("e")).status).toBeLessThan(300);
		expect((await add("f")).status).toBe(409);
	});

	it("keeps one team's webhooks from another's address", async () => {
		const mine = await app("pager");
		const other = await app();
		const path = `/teams/team-${other.service}/webhooks/${mine.hooks[0].id}`;
		expect((await api("DELETE", path)).status).toBe(404);
		expect((await api("POST", `${path}/test`, {})).status).toBe(404);
		expect(received).toEqual([]);
	});

	it("shows the secret once, and the address and secret nowhere else", async () => {
		const logged: unknown[] = [];
		const spies = (["log", "warn", "error", "info"] as const).map((level) =>
			vi.spyOn(console, level).mockImplementation((...args) => {
				logged.push(args);
			})
		);
		const { service } = await app();
		await seedMember("dev@x.test", { service });
		const url = `https://secretive.example/${PATH_MARKER}?token=${QUERY_MARKER}`;
		const added = await form(`/admin/apps/${service}/webhooks/new`, { name: "pager", url });
		expect(added.status).toBe(200);
		const secret = /whsec_[A-Za-z0-9+/=]+/.exec(added.text)?.[0] as string;
		expect(secret).toBeDefined();
		const id = await env.DB.prepare(
			"SELECT id FROM webhooks WHERE org_id = 'default' AND team_id = ?"
		)
			.bind(`team-${service}`)
			.first<string>("id");

		answer("secretive.example", 500);
		const tested = await form(`/admin/apps/${service}/webhooks/${id}/test`);
		const { stub, record } = await alert(service);
		const { incidentId } = await record();
		for (let attempt = 0; attempt < 7; attempt++) {
			await settle(stub);
			advance(60 * 60);
		}

		const shown = [
			(await get(`/admin/apps/${service}`)).text,
			(await get(tested.location as string)).text,
			(await get(`/admin/apps/${service}/webhooks/new`)).text,
			(await get(`/admin/alerts/${incidentId}`)).text,
			(await get("/admin/alerts")).text,
			(await api("GET", `/teams/team-${service}/webhooks`)).text,
			(await api("POST", `/teams/team-${service}/webhooks/${id}/test`, {})).text,
			JSON.stringify((await env.DB.prepare("SELECT * FROM audit_log").all()).results),
			JSON.stringify((await env.DB.prepare("SELECT * FROM webhook_deliveries").all()).results),
			JSON.stringify(
				(await env.DB.prepare("SELECT * FROM webhooks WHERE id = ?").bind(id).all()).results.map(
					({ url: _url, secret: _secret, ...rest }) => rest
				)
			),
			JSON.stringify(await emails.sent()),
			JSON.stringify(
				logged.map((args) => (args as unknown[]).map((a) => JSON.stringify(a) ?? String(a)))
			),
		];
		for (const spy of spies) spy.mockRestore();
		for (const text of shown) {
			expect(text).not.toContain(PATH_MARKER);
			expect(text).not.toContain(QUERY_MARKER);
			expect(text).not.toContain(secret);
		}
		expect(shown[0]).toContain("secretive.example");
	});

	it("sends a test at once, once, and says what happened", async () => {
		const { service, hooks } = await app("pager");
		const path = `/admin/apps/${service}/webhooks/${hooks[0].id}/test`;
		answer(hooks[0].host, 500);
		const failed = await form(path);
		expect(typesTo(hooks[0].host)).toEqual(["alert.test"]);
		await expectSigned(received[0], hooks[0].secret);
		expect((await get(failed.location as string)).text).toContain(
			"The test to pager failed: it answered 500."
		);
		answers.clear();
		const sent = await form(path);
		expect((await get(sent.location as string)).text).toContain("The test to pager was accepted.");
		expect(received).toHaveLength(2);
	});

	it("is done with plain forms, each with somewhere to come back to", async () => {
		const { service, hooks } = await app("pager");
		const base = `/admin/apps/${service}`;
		for (const action of ["test", "remove"]) {
			const back = await get(`${base}/webhooks/${hooks[0].id}/${action}`);
			expect(back.location).toBe(`${base}?webhook=signin`);
		}
		expect((await get(`${base}/webhooks`)).location).toBe(base);
		const nameless = await form(`${base}/webhooks/new`, { name: "", url: "https://x.example/" });
		expect(nameless.status).toBe(422);
		expect(nameless.text).toContain("Give the webhook a name.");
		const insecure = await form(`${base}/webhooks/new`, { name: "x", url: "http://x.example/" });
		expect(insecure.status).toBe(422);
		expect(insecure.text).toContain("starts with https://");
		const again = await form(`${base}/webhooks/new`, { name: "pager", url: "https://x.example/" });
		expect(again.status).toBe(409);
		expect(again.text).toContain("already has a webhook with this name");
		const removed = await form(`${base}/webhooks/${hooks[0].id}/remove`);
		expect((await get(removed.location as string)).text).toContain("Webhook removed.");
		expect(await webhookRow(hooks[0].id)).toBeNull();
		expect((await get("/admin/apps/nothing/webhooks/new")).status).toBe(404);
	});

	it("keeps the app's setting for error messages, off to begin with", async () => {
		const { service } = await app();
		const setting = () =>
			env.DB.prepare("SELECT webhook_messages FROM services WHERE id = ?")
				.bind(service)
				.first<number>("webhook_messages");
		expect(await setting()).toBe(0);
		await form(`/admin/apps/${service}/privacy`, { privacy: "standard", webhookMessages: "on" });
		expect(await setting()).toBe(1);
		expect((await get(`/admin/apps/${service}`)).text).toMatch(
			/name="webhookMessages"[^>]*checked/
		);
		await form(`/admin/apps/${service}/privacy`, { privacy: "standard" });
		expect(await setting()).toBe(0);
	});
});

describe("on the pages", () => {
	it("lists an alert's deliveries beside its emails, failures in the open", async () => {
		const { service, hooks } = await app("dead", "fine");
		await seedMember("dev@x.test", { service });
		answer(hooks[0].host, 500);
		const { stub, record } = await alert(service);
		const { incidentId } = await record();
		await settle(stub);
		await stub.ack("sam@x.test");
		await settle(stub);
		const page = (await get(`/admin/alerts/${incidentId}`)).text;
		const words = page.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");
		expect(words).toContain("Alert opened, 1 webhook sent");
		expect(words).toContain("1 webhook being tried again");
		expect(words).toContain("Alert acknowledged, 1 webhook sent");
		expect(words).toContain("Webhook dead Trying again: answered 500");
		expect(words).toContain("Webhook fine Sent");
	});

	it("counts a webhook as someone to tell, unless it is failing", async () => {
		const { service, hooks } = await app("pager");
		const { stub, record } = await alert(service);
		const { incidentId } = await record();
		await settle(stub);
		const pages = () =>
			Promise.all(
				[`/admin/apps/${service}`, `/admin/alerts/${incidentId}?service=${service}`].map(
					async (path) => (await get(path)).text
				)
			);
		for (const page of await pages()) {
			expect(page).not.toContain("Nobody gets alerts");
			expect(page).not.toContain("Nobody was emailed");
			expect(page).not.toContain("webhook is failing");
		}
		expect((await emails.sent()).map((e) => e.subject)).toEqual([]);
		answer(hooks[0].host, 500);
		await stub.ack();
		await settle(stub);
		for (const page of await pages()) expect(page).toContain("webhook is failing");
	});

	it("still says so when a team has neither people nor a webhook", async () => {
		const { service } = await app();
		expect((await get(`/admin/apps/${service}`)).text).toContain("Nobody gets alerts");
	});
});

describe("what is deleted", () => {
	it("takes deliveries with the app, and webhooks with the team", async () => {
		const { service } = await app("pager");
		const { stub, record } = await alert(service);
		await record();
		await settle(stub);
		const count = async (table: string) =>
			env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE org_id = 'default'`).first<number>(
				"n"
			);
		const before = (await count("webhook_deliveries")) as number;
		expect((await api("DELETE", `/services/${service}`)).status).toBe(204);
		expect(await count("webhook_deliveries")).toBe(before - 1);
		const webhooks = (await count("webhooks")) as number;
		expect((await api("DELETE", `/teams/team-${service}`)).status).toBe(204);
		expect(await count("webhooks")).toBe(webhooks - 1);
		expect(await waiting(stub)).toEqual({ events: 0, sends: 0 });
	});
});
