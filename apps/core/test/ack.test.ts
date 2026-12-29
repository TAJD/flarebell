import {
	createExecutionContext,
	env,
	runDurableObjectAlarm,
	waitOnExecutionContext,
} from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { IncidentState } from "../src/db/schema";
import type { Env } from "../src/env";
import { incidentName } from "../src/incident-types";
import worker from "../src/index";
import { DEFAULT_RULE } from "../src/rules-cache";
import { getAlert } from "../src/services/incidents";
import { ahead, notifications, runDue, seedMember, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ORIGIN = "https://flarebell.test";
const T0 = 1_797_602_520;
const notice = (words: string, id: string, tab: string) =>
	`<div class="notice" role="status"><p>${words}: <a href="/admin/alerts/${id}?state=${tab}">`;

let token: string;
let nextId = 0;

interface Options {
	signedIn?: boolean;
	origin?: string | null;
	env?: Env;
}

async function call(method: string, path: string, options: Options = {}) {
	const headers: Record<string, string> = {};
	if (options.signedIn !== false) headers["Cf-Access-Jwt-Assertion"] = token;
	if (method === "POST") {
		headers["Content-Type"] = "application/x-www-form-urlencoded";
		if (options.origin !== null) headers.Origin = options.origin ?? ORIGIN;
	}
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, { method, headers, redirect: "manual" }),
		options.env ?? env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { res, text: await res.text() };
}

const get = (path: string, options?: Options) => call("GET", path, options);
const post = (path: string, options?: Options) => call("POST", path, options);

async function fire(): Promise<string> {
	const fingerprint = `fp-${nextId++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint));
	const { incidentId } = await stub.record({
		incident: {
			orgId: "default",
			serviceId: "svc",
			serviceName: "svc",
			environment: "production",
			fingerprint,
			title: "TypeError in GET /issues/:id",
		},
		rule: {
			count: 1,
			windowMin: 5,
			cooldownMin: 30,
			resolveAfterMin: 60,
			hourlyCap: 20,
			enabled: true,
		},
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
	});
	return incidentId;
}

async function seed(state: IncidentState, org = "default", service = "svc"): Promise<string> {
	const id = `inc-${nextId++}`;
	await env.DB.prepare(
		`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
			first_seen_at, last_seen_at, updated_at)
		VALUES (?1, ?2, ?3, 'production', ?1, 'A title', ?4, 3, ?5, ?5, 1)`
	)
		.bind(id, org, service, state, T0)
		.run();
	return id;
}

const audits = async (target: string) =>
	(
		await env.DB.prepare("SELECT actor, action, target FROM audit_log WHERE target = ?")
			.bind(target)
			.all<{ actor: string; action: string; target: string }>()
	).results;

const stateOf = async (id: string) =>
	(
		await env.DB.prepare("SELECT state FROM incidents WHERE id = ?")
			.bind(id)
			.first<{ state: string }>()
	)?.state;

const transitions = async () => (await notifications.sent()).map((m) => m.transition);

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	token = await new SignJWT({ email: "admin@x.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience("flarebell-admin")
		.setExpirationTime("1h")
		.sign(keys.privateKey);
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
		String(input) === `${ISSUER}/cdn-cgi/access/certs`
			? Response.json({ keys: [jwk] })
			: new Response("down", { status: 500 })
	);
});

beforeEach(async () => {
	await notifications.reset();
	await env.DB.batch([
		env.DB.prepare("DELETE FROM audit_log"),
		env.DB.prepare("DELETE FROM notifications"),
		env.DB.prepare("DELETE FROM incidents"),
		env.DB.prepare("DELETE FROM team_members"),
		env.DB.prepare("DELETE FROM services"),
		env.DB.prepare("DELETE FROM teams"),
	]);
	await seedService("svc");
	await seedMember("dev@x.test");
	await seedService("other-svc", "other");
});

describe("acknowledging from the page", () => {
	it("acknowledges, records who did it and stops there", async () => {
		const id = await fire();
		const pressed = await post(`/admin/alerts/${id}/ack`);
		expect(pressed.res.status).toBe(303);
		expect(pressed.res.headers.get("Location")).toBe(`/admin/alerts?notice=acked&alert=${id}`);
		expect(await stateOf(id)).toBe("acked");
		expect(await audits(id)).toEqual([
			{ actor: "admin@x.test", action: "incident.ack", target: id },
		]);

		const list = (await get(`/admin/alerts?notice=acked&alert=${id}`)).text;
		expect(list).toContain(
			`${notice("Acknowledged", id, "acked")}TypeError in GET /issues/:id</a></p></div>`
		);

		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).not.toContain(">Acknowledge</button>");
		expect(text).toContain(">Mark as resolved</button>");
		expect(text).toMatch(
			/<li class="action">Acknowledged by admin@x\.test, <time datetime="[^"]+">\d{1,2} \w{3} \d{4}, \d\d:\d\d<\/time><\/li>/
		);
		expect(await transitions()).toEqual(["open"]);
	});

	it("says nothing changed when pressed twice, with one audit entry", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/ack`);
		const again = await post(`/admin/alerts/${id}/ack`);
		expect(again.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=unchanged`);
		expect(await audits(id)).toHaveLength(1);
		const { text } = await get(`/admin/alerts/${id}?notice=unchanged`);
		expect(text).toContain(
			'<div class="notice" role="status"><p>Nothing changed. This alert was already acknowledged.</p></div>'
		);
	});
});

describe("emails that failed", () => {
	it("says they're waiting, then that they went in a catch-up", async () => {
		const id = await seed("open");
		await env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition,
				status, sent_at, missed_since, summary_id)
			VALUES ('w', 'default', ?1, 'w', 'w@x.test', 'open', 'failed', ?2, ?2, NULL),
				('c', 'default', ?1, 'c', 'c@x.test', 'open', 'failed', ?2, ?2, 'catchup:1')`
		)
			.bind(id, T0)
			.run();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("Waiting to be sent");
		expect(text).toContain("Sent in a catch-up email");
		// The catch-up counts as emailed, though no one on the team has confirmed since.
		const list = (await get("/admin/alerts")).text;
		expect(list).toContain('class="row');
		expect(list).not.toContain("Nobody was emailed");
	});
});

describe("resolving from the page", () => {
	it("resolves without an email, records who did it and takes the buttons away", async () => {
		const id = await fire();
		const pressed = await post(`/admin/alerts/${id}/resolve`);
		expect(pressed.res.status).toBe(303);
		expect(pressed.res.headers.get("Location")).toBe(`/admin/alerts?notice=resolved&alert=${id}`);
		expect(await stateOf(id)).toBe("resolved");
		expect(await audits(id)).toEqual([
			{ actor: "admin@x.test", action: "incident.resolve", target: id },
		]);
		expect(await transitions()).toEqual(["open"]);

		const list = (await get(`/admin/alerts?notice=resolved&alert=${id}`)).text;
		expect(list).toContain(notice("Marked as resolved", id, "resolved"));

		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).not.toContain(">Mark as resolved</button>");
		expect(text).toContain("Marked as resolved by admin@x.test, <time");
	});

	it("says so when pressed on an alert that is already resolved", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/resolve`);
		const again = await post(`/admin/alerts/${id}/ack`);
		expect(again.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=unchanged`);
		expect(await audits(id)).toHaveLength(1);
		const { text } = await get(`/admin/alerts/${id}?notice=unchanged`);
		expect(text).toContain("Nothing changed. This alert was already resolved.");
	});
});

describe("buttons", () => {
	it.each([
		["open", true, true],
		["regressed", true, true],
		["acked", false, true],
		["resolved", false, false],
	] as const)("for a %s alert", async (state, ack, resolve) => {
		const id = await seed(state);
		const { text } = await get(`/admin/alerts/${id}?service=svc`);
		const form = (action: string) =>
			`<form method="post" action="/admin/alerts/${id}/${action}?${
				state === "acked" || state === "resolved" ? `state=${state}&amp;` : ""
			}service=svc">`;
		expect(text.includes(form("ack"))).toBe(ack);
		expect(text.includes(form("resolve"))).toBe(resolve);
		expect(
			text.includes(
				'<button class="btn" type="submit" aria-describedby="actions-note">Acknowledge</button>'
			)
		).toBe(ack);
		expect(
			text.includes(
				'<button class="ctl" type="submit" aria-describedby="actions-note">Mark as resolved</button>'
			)
		).toBe(resolve);
		expect(text).toContain('<p id="actions-note">');
		expect(text).toContain(">Mute</button>");
		expect(text.includes("reminder emails come less often.")).toBe(ack);
		expect(text.includes("Mark as resolved ends the alert now, without an email.")).toBe(resolve);
		expect(text).not.toContain('class="btn" href=');
	});

	it("puts the sentence, the buttons, the error, the details and what happened in order", async () => {
		const id = await seed("open");
		const { text } = await get(`/admin/alerts/${id}`);
		const found = [
			"</h1>",
			'class="lede"',
			'class="acts"',
			"<h3>Error</h3>",
			"<h3>Details</h3>",
			"<h3>What happened</h3>",
		].map((needle) => text.indexOf(needle));
		expect(found).not.toContain(-1);
		expect(found).toEqual([...found].sort((a, b) => a - b));
	});
});

describe("refusals", () => {
	it("returns 404 and leaves the object alone for unknown, foreign and unseen alerts", async () => {
		const getByName = vi.fn();
		const spy = { ...env, INCIDENT: { getByName } } as unknown as Env;
		const foreign = await seed("open", "other", "other-svc");
		const observing = await seed("observing");
		for (const id of ["missing", foreign, observing]) {
			for (const action of ["ack", "resolve", "undo"]) {
				const { res } = await post(`/admin/alerts/${id}/${action}`, { env: spy });
				expect(res.status).toBe(404);
			}
		}
		expect(getByName).not.toHaveBeenCalled();
		expect(await stateOf(foreign)).toBe("open");
	});

	it("refuses signed-out, cross-site and origin-less posts without changing anything", async () => {
		const id = await fire();
		expect((await post(`/admin/alerts/${id}/ack`, { signedIn: false })).res.status).toBe(401);
		expect(
			(await post(`/admin/alerts/${id}/resolve`, { origin: "https://evil.example" })).res.status
		).toBe(403);
		expect((await post(`/admin/alerts/${id}/ack`, { origin: null })).res.status).toBe(403);
		expect(await stateOf(id)).toBe("open");
		expect(await audits(id)).toEqual([]);
	});
});

describe("filters and notices", () => {
	it("keeps the filters through the redirect", async () => {
		const id = await fire();
		const { res } = await post(`/admin/alerts/${id}/ack?state=resolved&service=svc&junk=1`);
		expect(res.headers.get("Location")).toBe(
			`/admin/alerts?state=resolved&service=svc&notice=acked&alert=${id}`
		);
		const unknown = await post(`/admin/alerts/${id}/resolve?service=nope`);
		expect(unknown.res.headers.get("Location")).toBe(`/admin/alerts?notice=resolved&alert=${id}`);
	});

	it("shows a notice only when it is true, and never carries it into links", async () => {
		const open = await seed("open");
		for (const code of ["acked", "resolved", "unchanged", "bogus", "%3Cscript%3E", ""]) {
			for (const path of [`/admin/alerts/${open}?`, `/admin/alerts?alert=${open}&`]) {
				const { text } = await get(`${path}notice=${code}`);
				expect(text).not.toContain('role="status"');
				expect(text.match(/<script>/g)).toHaveLength(1);
			}
		}
		const foreign = await seed("acked", "other", "other-svc");
		for (const alert of [foreign, "missing"]) {
			const { text } = await get(`/admin/alerts?notice=acked&alert=${alert}`);
			expect(text).not.toContain('role="status"');
		}
		const acked = await seed("acked");
		expect((await get(`/admin/alerts?notice=resolved&alert=${acked}`)).text).not.toContain(
			'role="status"'
		);
		const shown = (await get(`/admin/alerts?notice=acked&alert=${acked}&title=Fake`)).text;
		expect(shown).toContain(`${notice("Acknowledged", acked, "acked")}A title</a>`);
		expect(shown).not.toContain("Fake");
		expect(shown).not.toMatch(/(href|action)="[^"]*notice=/);
	});
});

describe("activity", () => {
	it("escapes the actor and uses the page's date format", async () => {
		const id = await seed("acked");
		await env.DB.prepare(
			"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES ('a1', 'default', ?, 'incident.ack', ?, ?)"
		)
			.bind("<img src=x onerror=alert(1)>", id, T0)
			.run();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain(
			'<li class="action">Acknowledged by &lt;img src=x onerror=alert(1)&gt;, <time datetime="2026-12-18T14:02:00.000Z">18 Dec 2026, 14:02</time></li>'
		);
		expect(text).not.toContain("<img src=x");
	});

	it("is left out when empty, and ignores other actions and other alerts", async () => {
		const id = await seed("open");
		const other = await seed("open");
		await env.DB.batch([
			env.DB.prepare(
				"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES ('a1', 'default', 'x', 'service.create', ?, 1)"
			).bind(id),
			env.DB.prepare(
				"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES ('a2', 'default', 'y', 'incident.ack', ?, 1)"
			).bind(other),
		]);
		expect((await get(`/admin/alerts/${id}`)).text).not.toContain('class="happened"');
	});

	it("lists the newest 50 first", async () => {
		const id = await seed("resolved");
		await env.DB.batch(
			Array.from({ length: 52 }, (_, i) =>
				env.DB.prepare(
					"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES (?, 'default', ?, 'incident.ack', ?, ?)"
				).bind(`a${i}`, `user${i}`, id, 100 + i)
			)
		);
		const { activity } = await getAlert({ env, orgId: "default", actor: "t", access: "full" }, id);
		expect(activity).toHaveLength(50);
		expect(activity[0].actor).toBe("user51");
		expect(activity[49].actor).toBe("user2");
	});
});

describe("undoing a resolve", () => {
	const resolvedList = async (id: string) =>
		(await get(`/admin/alerts?notice=resolved&alert=${id}`)).text;
	const undoForm = (id: string, query = "") =>
		`<form method="post" action="/admin/alerts/${id}/undo${query}"><button class="ctl" type="submit">Undo</button></form>`;
	const fingerprintOf = async (id: string) =>
		(await env.DB.prepare("SELECT fingerprint FROM incidents WHERE id = ?")
			.bind(id)
			.first<string>("fingerprint")) as string;
	const actions = async (id: string) => (await audits(id)).map((a) => a.action);

	it("is offered after marking as resolved, and only then", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/ack?service=svc`);
		const acked = (await get(`/admin/alerts?notice=acked&alert=${id}`)).text;
		expect(acked).not.toContain("/undo");
		await post(`/admin/alerts/${id}/resolve?service=svc`);
		const list = (await get(`/admin/alerts?service=svc&notice=resolved&alert=${id}`)).text;
		expect(list).toContain(undoForm(id, "?service=svc"));
		expect((await get(`/admin/alerts/${id}`)).text).not.toContain("/undo");
	});

	it.each(["open", "acked"] as const)("puts an %s alert back and sends nothing", async (state) => {
		const id = await fire();
		if (state === "acked") await post(`/admin/alerts/${id}/ack`);
		await post(`/admin/alerts/${id}/resolve`);
		await notifications.reset();

		const pressed = await post(`/admin/alerts/${id}/undo`);

		expect(pressed.res.status).toBe(303);
		expect(pressed.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=undone`);
		expect(await stateOf(id)).toBe(state);
		expect(
			await env.DB.prepare("SELECT resolved_at, resolved_by, count_since_open FROM incidents")
				.bind()
				.first()
		).toEqual({ resolved_at: null, resolved_by: null, count_since_open: 1 });
		expect(await transitions()).toEqual([]);
		expect(await audits(id)).toContainEqual({
			actor: "admin@x.test",
			action: "incident.undo_resolve",
			target: id,
		});
		const { text } = await get(`/admin/alerts/${id}?notice=undone`);
		expect(text).toContain("Undone. This alert is as it was before it was marked as resolved.");
		expect(text).toContain('<li class="action">Resolve undone by admin@x.test, ');
		expect(text).toContain(">Mark as resolved</button>");
	});

	it("changes nothing the second time, and says so", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/resolve`);
		await post(`/admin/alerts/${id}/undo`);
		const again = await post(`/admin/alerts/${id}/undo`);
		expect(again.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=notundone`);
		expect(await actions(id)).toEqual(["incident.resolve", "incident.undo_resolve"]);
		expect((await get(`/admin/alerts/${id}?notice=notundone`)).text).toContain(
			"Nothing changed. This alert is already open again"
		);
	});

	it("changes nothing when the error has come back, and says so", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/resolve`);
		const fingerprint = await fingerprintOf(id);
		await env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint)).record({
			incident: {
				orgId: "default",
				serviceId: "svc",
				serviceName: "svc",
				environment: "production",
				fingerprint,
				title: "TypeError in GET /issues/:id",
			},
			rule: { ...DEFAULT_RULE, count: 1 },
			muted: false,
			events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
		});
		expect(await stateOf(id)).toBe("regressed");
		expect(await resolvedList(id)).not.toContain("/undo");

		const pressed = await post(`/admin/alerts/${id}/undo`);

		expect(pressed.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=notundone`);
		expect(await stateOf(id)).toBe("regressed");
		expect(await actions(id)).toEqual(["incident.resolve"]);
		expect((await get(`/admin/alerts/${id}?notice=notundone`)).text).toContain(
			"the error came back, or Undo was already pressed"
		);
	});

	it("has nothing to undo for an alert that went quiet", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(ahead());
		const id = await fire();
		const stub = env.INCIDENT.getByName(
			incidentName("default", "svc", "production", await fingerprintOf(id))
		);
		await runDue(stub);
		vi.setSystemTime(Date.now() + 2 * 3600_000);
		await runDurableObjectAlarm(stub);
		// Back to now, so that the sign-in token hasn't expired.
		vi.useRealTimers();
		expect(await stateOf(id)).toBe("resolved");
		const pressed = await post(`/admin/alerts/${id}/undo`);
		expect(pressed.res.headers.get("Location")).toBe(`/admin/alerts/${id}?notice=notundone`);
		expect((await get(`/admin/alerts/${id}?notice=notundone`)).text).toContain(
			"There is nothing to undo on this alert."
		);
	});

	it("can be pressed again after signing in again", async () => {
		const id = await fire();
		await post(`/admin/alerts/${id}/resolve`);
		const back = await get(`/admin/alerts/${id}/undo?service=svc`);
		expect(back.res.headers.get("Location")).toBe(
			`/admin/alerts?service=svc&notice=undosignin&alert=${id}`
		);
		const list = (await get(back.res.headers.get("Location") as string)).text;
		expect(list).toContain("Nothing was undone. If you had to sign in again, press Undo again.");
		expect(list).toContain(undoForm(id, "?service=svc"));
		expect(await stateOf(id)).toBe("resolved");
	});

	it.each([
		["signed out", { signedIn: false }, 401],
		["from another site", { origin: "https://evil.test" }, 403],
	] as const)("is refused %s", async (_, options, status) => {
		const id = await fire();
		await post(`/admin/alerts/${id}/resolve`);
		expect((await post(`/admin/alerts/${id}/undo`, options)).res.status).toBe(status);
		expect(await stateOf(id)).toBe("resolved");
	});

	it("doesn't reach another organisation's alert", async () => {
		const id = await seed("resolved", "other", "other-svc");
		expect((await post(`/admin/alerts/${id}/undo`)).res.status).toBe(404);
		expect(await stateOf(id)).toBe("resolved");
	});
});
