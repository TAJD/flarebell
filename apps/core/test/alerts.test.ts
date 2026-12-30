import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import type { ErrorKind } from "@flarebell/shared";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { sentence } from "../src/admin/alerts";
import { ago } from "../src/admin/layout";
import type { IncidentState } from "../src/db/schema";
import { incidentName, type RuleConfig } from "../src/incident-types";
import worker from "../src/index";
import { DEFAULT_RULE } from "../src/rules-cache";
import { failingNow, getAlert } from "../src/services/incidents";
import { notifications, seedMember, seedService } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const T0 = 1_797_602_520;

let token: string;
let nextId = 0;

async function get(
	path: string,
	headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": token }
) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://flarebell.test${path}`, { headers, redirect: "manual" }),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { res, text: await res.text() };
}

async function post(path: string) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`https://flarebell.test${path}`, {
			method: "POST",
			headers: {
				"Cf-Access-Jwt-Assertion": token,
				Origin: "https://flarebell.test",
				"Content-Type": "application/x-www-form-urlencoded",
			},
			redirect: "manual",
		}),
		env,
		ctx
	);
	await waitOnExecutionContext(ctx);
	expect(res.status).toBe(303);
}

interface Seed {
	id?: string;
	service?: string;
	org?: string;
	state?: IncidentState;
	title?: string;
	environment?: string;
	count?: number;
	first?: number;
	last?: number;
	version?: string | null;
	sample?: unknown;
	message?: string;
	resolveAfter?: number;
	kind?: ErrorKind;
}

async function incident(seed: Seed = {}): Promise<string> {
	const id = seed.id ?? `inc-${nextId++}`;
	const key = seed.sample === undefined ? null : `samples/${id}`;
	if (key) await env.SAMPLES.put(key, JSON.stringify(seed.sample));
	await env.DB.prepare(
		`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
			first_seen_at, last_seen_at, first_seen_version, sample_r2_key, updated_at, error_message,
			resolve_after_min, error_kind)
		VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?)`
	)
		.bind(
			id,
			seed.org ?? "default",
			seed.service ?? "svc",
			seed.environment ?? "production",
			id,
			seed.title ?? `Title of ${id}`,
			seed.state ?? "open",
			seed.count ?? 3,
			seed.first ?? T0,
			seed.last ?? T0,
			seed.version ?? null,
			key,
			seed.message ?? null,
			seed.resolveAfter ?? null,
			seed.kind ?? null
		)
		.run();
	return id;
}

async function email(
	incidentId: string,
	status: "sent" | "failed" | "capped",
	extra: { transition?: string; recipient?: string; error?: string; at?: number } = {}
) {
	await env.DB.prepare(
		`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, error, sent_at)
		VALUES (?, 'default', ?, ?, ?, ?, ?, ?, ?)`
	)
		.bind(
			crypto.randomUUID(),
			incidentId,
			crypto.randomUUID(),
			extra.recipient ?? "dev@x.test",
			extra.transition ?? "open",
			status,
			extra.error ?? null,
			extra.at ?? T0
		)
		.run();
}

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
	await env.DB.batch([
		env.DB.prepare("DELETE FROM notifications"),
		env.DB.prepare("DELETE FROM incidents"),
		env.DB.prepare("DELETE FROM team_members"),
		env.DB.prepare("DELETE FROM services"),
		env.DB.prepare("DELETE FROM teams"),
	]);
	await seedService("svc");
	await seedService("other-svc", "other");
});

const confirm = () => seedMember("dev@x.test");

const rows = (html: string) =>
	[...html.matchAll(/<span class="t">(.*?)<\/span>/g)].map((m) => m[1]);
const tabs = (html: string) =>
	[
		...html.matchAll(/<a class="ctl" href="\/admin\/alerts(?:\?[^"]*)?"[^>]*>([^<]* \d+)<\/a>/g),
	].map((m) => m[1]);
const selected = (html: string) => html.match(/aria-current="page">([^<]* \d+)<\/a>/)?.[1] ?? "";

describe("access", () => {
	it("redirects /admin to the list", async () => {
		const { res } = await get("/admin");
		expect(res.status).toBe(302);
		expect(res.headers.get("Location")).toBe("/admin/alerts");
	});

	it("refuses a signed-out request", async () => {
		expect((await get("/admin/alerts", {})).res.status).toBe(401);
		expect((await get("/admin/alerts/x", {})).res.status).toBe(401);
		expect((await get("/admin", {})).res.status).toBe(401);
	});
});

describe("list", () => {
	it("opens on the alerts to review, newest first, with counts", async () => {
		await confirm();
		await incident({ title: "Old open", last: T0 });
		const newest = await incident({ title: "Newest open", state: "regressed", last: T0 + 100 });
		await incident({ title: "Acked", state: "acked", last: T0 + 50, count: 1 });
		await incident({ title: "Done", state: "resolved", last: T0 + 10 });
		await incident({ title: "Done newer", state: "resolved", last: T0 + 20 });
		await email(newest, "sent");
		await email(newest, "sent");
		await email(newest, "failed");
		await email(newest, "capped");
		const { res, text } = await get("/admin/alerts");
		expect(res.status).toBe(200);
		expect(text).toMatch(/^<!doctype html>/i);
		expect(text).toContain("<h1>2 alerts to review</h1>");
		expect(rows(text)).toEqual(["Newest open", "Old open"]);
		expect(text).toContain("Back again");
		expect(text).toContain('<time datetime="2026-12-18T14:02:00.000Z">18 Dec 2026, 14:02</time>');
		expect(text).toContain("All times are in UTC.");
		expect(text).toContain("3 errors<");
		const acked = (await get("/admin/alerts?state=acked")).text;
		expect(rows(acked)).toEqual(["Acked"]);
		expect(acked).toContain("1 error<");
		expect(rows((await get("/admin/alerts?state=resolved")).text)).toEqual(["Done newer", "Done"]);
	});

	const card = (html: string, title: string) =>
		html.match(
			new RegExp(`<a class="([^"]*)"[^>]*>\\s*<span class="t">${title}</span>[\\s\\S]*?</a>`)
		) ?? ["", "", ""];
	const words = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/\s+/g, " ");

	it("is yellow and says Failing now only while errors are recent", async () => {
		const now = Math.floor(Date.now() / 1000);
		await incident({ title: "Firing", last: now - 120 });
		await incident({ title: "Silent", state: "regressed", last: now - 5 * 3600 });
		await incident({ title: "Seen to", state: "acked", last: now - 120 });
		await incident({ title: "Over", state: "resolved", last: now - 120 });
		const list = (await get("/admin/alerts")).text;
		const [firing, firingClass] = card(list, "Firing");
		expect(firingClass).toBe("row");
		expect(words(firing)).toContain(
			"Failing now Nobody was emailed svc 3 errors last 2 minutes ago"
		);
		const [silent, silentClass] = card(list, "Silent");
		expect(silentClass).toBe("row pale");
		expect(words(silent)).toContain("Quiet for 5 hours Back again Nobody was emailed svc");
		expect(silent).toMatch(/title="[^"]* UTC">5 hours ago<\/time>/);
		expect(card((await get("/admin/alerts?state=acked")).text, "Seen to")[1]).toBe("row");
		const [over, overClass] = card((await get("/admin/alerts?state=resolved")).text, "Over");
		expect(overClass).toBe("row pale");
		expect(over).not.toContain("Failing now");
	});

	it("shows the error message under the title, and nothing when there is none", async () => {
		await incident({ title: "Told", message: "<b>no customer</b>" });
		await incident({ title: "Mute" });
		const { text } = await get("/admin/alerts");
		expect(card(text, "Told")[0]).toContain(
			'<span class="msg">&lt;b&gt;no customer&lt;/b&gt;</span>'
		);
		expect(card(text, "Mute")[0]).not.toContain('class="msg"');
	});

	it.each([
		["open", 30, 30 * 60 - 1, true],
		["open", 30, 30 * 60, false],
		["acked", 60, 59 * 60, true],
		["regressed", 5, 10 * 60 - 1, true],
		["open", 5, 10 * 60, false],
		["open", null, 30 * 60 - 1, true],
		["open", null, 30 * 60, false],
		["resolved", 30, 0, false],
	] as const)(
		"a %s alert with a resolve time of %s, quiet for %i seconds, is failing now: %s",
		(state, resolve_after_min, quiet, failing) => {
			expect(failingNow({ state, resolve_after_min, last_seen_at: T0 }, T0 + quiet)).toBe(failing);
		}
	);

	it.each([
		[59, "just now"],
		[60, "1 minute ago"],
		[3599, "59 minutes ago"],
		[3600, "1 hour ago"],
		[48 * 3600 - 1, "47 hours ago"],
		[48 * 3600, "2 days ago"],
	])("says %i seconds as %s", async (since, said) => {
		expect(String(await ago(T0, T0 + since))).toContain(`>${said}</time>`);
	});

	it("shows the single-alert heading and names a non-production environment", async () => {
		await incident({ title: "One", environment: "staging" });
		const { text } = await get("/admin/alerts");
		expect(text).toContain("<h1>1 alert to review</h1>");
		expect(text).toContain("svc (staging)");
	});

	it("leaves out observing and expired alerts", async () => {
		await incident({ title: "Seen", state: "observing" });
		await incident({ title: "Gone", state: "expired" });
		const { text } = await get("/admin/alerts");
		expect(rows(text)).toEqual([]);
		expect(text).toContain("<h1>Nothing to review</h1>");
	});

	it("counts every open alert but lists 50 and says so", async () => {
		await env.DB.batch(
			Array.from({ length: 52 }, (_, i) =>
				env.DB.prepare(
					`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
						first_seen_at, last_seen_at, updated_at)
					VALUES (?, 'default', 'svc', 'production', ?, ?, 'open', 1, 1, ?, 1)`
				).bind(`bulk-${i}`, `bulk-${i}`, `Bulk ${i}`, 1000 + i)
			)
		);
		const { text } = await get("/admin/alerts");
		expect(text).toContain("<h1>52 alerts to review</h1>");
		expect(rows(text)).toHaveLength(50);
		expect(rows(text)[0]).toBe("Bulk 51");
		expect(text).toContain("Showing the 50 most recently seen of 52.");
	});

	it.each([
		["", "review"],
		["?state=acked", "acked"],
		["?state=resolved", "resolved"],
		["?state=open", "review"],
		["?state=all", "review"],
		["?state=bogus", "review"],
	])("opens %s on the %s tab, and counts every tab", async (query, tab) => {
		await incident({ title: "review", state: "regressed" });
		await incident({ title: "acked", state: "acked" });
		await incident({ title: "acked 2", state: "acked" });
		await incident({ title: "resolved", state: "resolved" });
		const { text } = await get(`/admin/alerts${query}`);
		expect(rows(text).every((title) => title.startsWith(tab))).toBe(true);
		expect(rows(text)).toHaveLength(tab === "acked" ? 2 : 1);
		expect(tabs(text)).toEqual(["To review 1", "Acknowledged 2", "Resolved 1", "Muted 0"]);
		expect(selected(text)).toBe(
			{ review: "To review 1", acked: "Acknowledged 2", resolved: "Resolved 1" }[tab]
		);
		expect(text).toContain("<h1>1 alert to review</h1>");
		expect(text).not.toContain("<h2>Open</h2>");
	});

	it("filters by service, counts within it, and ignores unknown services", async () => {
		await seedService("svc2");
		await incident({ title: "In svc" });
		await incident({ title: "In svc2 a", service: "svc2", last: T0 + 1 });
		await incident({ title: "In svc2 b", service: "svc2", last: T0 + 2 });
		const filtered = (await get("/admin/alerts?service=svc2")).text;
		expect(filtered).toContain("<h1>2 alerts to review</h1>");
		expect(tabs(filtered)).toEqual(["To review 2", "Acknowledged 0", "Resolved 0", "Muted 0"]);
		expect(rows(filtered)).toEqual(["In svc2 b", "In svc2 a"]);
		expect(filtered).toContain('<option value="svc2" selected>');
		for (const bad of ["nope", "other-svc", ""]) {
			const { text } = await get(`/admin/alerts?service=${bad}`);
			expect(rows(text)).toHaveLength(3);
			expect(text).not.toContain(" selected>");
		}
	});

	it("keeps the tab and app in every link", async () => {
		const id = await incident({ title: "Keep", state: "acked" });
		const { text } = await get("/admin/alerts?state=acked&service=svc");
		expect(text).toContain(
			`id="row-${id}" href="/admin/alerts/${id}?state=acked&amp;service=svc#row-${id}"`
		);
		expect(text).toContain('href="/admin/alerts?state=resolved&amp;service=svc"');
		expect(text).toContain('href="/admin/alerts?service=svc">To review');
		expect(text).toContain('<input type="hidden" name="state" value="acked">');
		expect(text).toContain('<label for="service">App</label>');
		expect(text).toContain('<option value="">All apps</option>');
		const detail = (await get(`/admin/alerts/${id}?service=svc`)).text;
		expect(detail).toContain(
			'<a class="back" href="/admin/alerts?state=acked&amp;service=svc">All alerts</a>'
		);
	});

	it.each([
		["open", "To review 1"],
		["regressed", "To review 1"],
		["acked", "Acknowledged 1"],
		["resolved", "Resolved 1"],
	] as const)("selects its own tab on a %s alert's page", async (state, tab) => {
		const id = await incident({ state });
		for (const query of ["", "?state=acked", "?state=resolved"]) {
			const { text } = await get(`/admin/alerts/${id}${query}`);
			expect(selected(text)).toBe(tab);
			expect(rows(text)).toHaveLength(1);
			expect(text).toContain('<nav class="filters own"');
		}
	});

	it("never lists another org's alerts", async () => {
		await incident({ title: "Mine" });
		await incident({ title: "Theirs", org: "other", service: "other-svc" });
		const { text } = await get("/admin/alerts");
		expect(rows(text)).toEqual(["Mine"]);
		expect(text).toContain("<h1>1 alert to review</h1>");
		expect(text).not.toContain("other-svc");
	});

	it("answers an unknown admin page with HTML, and only after Access", async () => {
		const page = await get("/admin/nope", {
			"Cf-Access-Jwt-Assertion": token,
			Accept: "text/html",
		});
		expect(page.res.status).toBe(404);
		expect(page.text).toContain("<h1>Page not found</h1>");
		const anonymous = await get("/admin/nope", { Accept: "text/html" });
		expect(anonymous.res.status).toBe(401);
	});

	it("says there are no alerts yet, on every tab", async () => {
		for (const query of ["", "?state=acked", "?state=resolved"]) {
			const { text } = await get(`/admin/alerts${query}`);
			expect(text).toContain("Alerts appear here once a connected app starts failing.");
		}
	});

	it("says that an error arrived without sending an alert, and where to see what it takes", async () => {
		const said = 'It hasn\'t sent an alert. <a href="/admin/apps/svc#check">See what it takes</a>';
		await incident({ state: "observing" });
		const { text } = await get("/admin/alerts");
		expect(text).toContain("<p>There are no alerts yet.</p>");
		expect(text).toContain("An error from svc arrived");
		expect(text).toContain(said);
		await incident({ state: "resolved" });
		const later = (await get("/admin/alerts?service=svc")).text;
		expect(later).toContain("Nothing to review for svc.");
		expect(later).toContain(said);
		expect((await get("/admin/alerts?kind=job")).text).not.toContain(said);
		await incident({ state: "open" });
		expect((await get("/admin/alerts")).text).not.toContain(said);
	});

	it("leaves out another org's errors that sent no alert", async () => {
		await seedService("theirs", "other");
		await incident({ state: "observing", org: "other", service: "theirs" });
		expect((await get("/admin/alerts")).text).toContain("Alerts appear here once");
	});

	it.each([
		["", "Nothing to review.", "Nothing to review for svc."],
		["?state=acked", "No alerts are acknowledged.", "No alerts for svc are acknowledged."],
		["?state=resolved", "No alerts are resolved.", "No alerts for svc are resolved."],
	])("says the tab %s is empty in its own words", async (query, words, forApp) => {
		await incident({ state: query === "" ? "acked" : "open" });
		const { text } = await get(`/admin/alerts${query}`);
		expect(text).toContain(`<p>${words}</p>`);
		expect(text).not.toContain("Alerts appear here");
		const app = (await get(`/admin/alerts${query}${query ? "&" : "?"}service=svc`)).text;
		expect(app).toContain(`<p>${forApp} <a href="/admin/alerts${query}">Show all apps</a></p>`);
	});

	it("sets a strict CSP and no-store, and has a skip link, a preloaded font and one h1", async () => {
		await incident();
		const { res, text } = await get("/admin/alerts");
		const csp = res.headers.get("Content-Security-Policy") ?? "";
		for (const part of [
			"default-src 'none'",
			"style-src 'unsafe-inline'",
			"font-src 'self'",
			"img-src 'self'",
			"form-action 'self'",
			"frame-ancestors 'none'",
			"base-uri 'none'",
		]) {
			expect(csp).toContain(part);
		}
		const scripts = [...text.matchAll(/<script[^>]*>([\s\S]*?)<\/script>/g)];
		expect(scripts).toHaveLength(1);
		const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(scripts[0][1]));
		const hash = btoa(String.fromCharCode(...new Uint8Array(digest)));
		expect(csp.match(/script-src[^;]*/g)).toEqual([`script-src 'sha256-${hash}'`]);
		expect(res.headers.get("Cache-Control")).toBe("no-store");
		expect(text).toContain('<a class="skip" href="#alerts">Skip to alerts</a>');
		expect(text).toContain('<link rel="preload" href="/fonts/gabarito-latin-wght-normal.woff2"');
		expect(text).toContain('<link rel="icon" href="/favicon.svg" type="image/svg+xml">');
		expect(text).toContain(
			'<span class="brand"><img src="/favicon.svg" alt="" width="32" height="32"><span class="word">Flarebell</span>'
		);
		expect(text.match(/<h1>/g)).toHaveLength(1);
	});
});

describe("the kind filter", () => {
	const kindSelect = '<select class="ctl" id="kind" name="kind">';

	it("is there only when the app has an alert that isn't a web request", async () => {
		await incident({ title: "Plain" });
		expect((await get("/admin/alerts")).text).not.toContain(kindSelect);
		await seedService("svc2");
		await incident({ title: "Nightly", service: "svc2", kind: "job", state: "resolved" });
		expect((await get("/admin/alerts")).text).toContain(kindSelect);
		expect((await get("/admin/alerts?service=svc2")).text).toContain(kindSelect);
		expect((await get("/admin/alerts?service=svc")).text).not.toContain(kindSelect);
	});

	it("narrows every tab and count, and is kept in the links", async () => {
		const id = await incident({ title: "Web" });
		await incident({ title: "Backup", kind: "job" });
		await incident({ title: "Old backup", kind: "job", state: "resolved" });
		const jobs = (await get("/admin/alerts?kind=job")).text;
		expect(rows(jobs)).toEqual(["Backup"]);
		expect(tabs(jobs)).toEqual(["To review 1", "Acknowledged 0", "Resolved 1", "Muted 0"]);
		expect(jobs).toContain('<option value="job" selected>Job</option>');
		expect(jobs).toContain('href="/admin/alerts?state=resolved&amp;kind=job"');
		expect(rows((await get("/admin/alerts?kind=request")).text)).toEqual(["Web"]);
		expect(rows((await get("/admin/alerts?kind=cron")).text)).toHaveLength(2);
		expect((await get(`/admin/alerts/${id}?kind=request`)).text).toContain(
			'<a class="back" href="/admin/alerts?kind=request">All alerts</a>'
		);
	});

	it("says when there are none of a kind", async () => {
		await incident({ title: "Web" });
		const { text } = await get("/admin/alerts?kind=job&service=svc");
		expect(text).toContain("Nothing to review for jobs in svc.");
		expect(text).toContain('<a href="/admin/alerts?service=svc">Show all kinds</a>');
		expect(text).not.toContain("There are no alerts yet");
	});

	it("leaves the request line off the page of an alert that isn't one", async () => {
		const error = { name: "Error", message: "boom" };
		const id = await incident({
			kind: "job",
			sample: { errorKind: "job", method: "JOB", status: 500, error },
		});
		expect((await get(`/admin/alerts/${id}`)).text).not.toContain("<dt>Request</dt>");
	});
});

describe("details", () => {
	it("shows the first alert beside the list and marks the chosen one", async () => {
		const first = await incident({ title: "Newest", last: T0 + 5, version: "ver-123" });
		await incident({ title: "Older" });
		const { text } = await get("/admin/alerts");
		expect(text).toContain('data-view="list"');
		expect(text).toContain('<h2 id="detail-title">Newest</h2>');
		expect(text).toContain(`href="/admin/alerts/${first}#row-${first}" aria-current="true"`);
		expect(text).toContain("ver-123");
		expect((await get(`/admin/alerts/${first}`)).text).toContain('data-view="detail"');
	});

	it("shows a stored error and stack", async () => {
		const id = await incident({
			sample: {
				method: "GET",
				status: 500,
				error: { name: "TypeError", message: "boom", stack: "TypeError: boom\n  at a (b.ts:1:1)" },
			},
		});
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("<strong>TypeError: boom</strong>");
		expect(text).toContain('<pre id="error">TypeError: boom\n  at a (b.ts:1:1)</pre>');
	});

	it("shows an error stored with no message", async () => {
		const id = await incident({
			message: "",
			sample: {
				method: "GET",
				status: 500,
				error: { name: "TypeError", message: "", stack: "    at a (b.ts:1:1)" },
			},
		});
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("<strong>TypeError</strong>");
		expect(text).not.toContain('class="msg"');
	});

	it("says when the sample has gone", async () => {
		const id = await incident();
		const gone = await incident();
		await env.DB.prepare("UPDATE incidents SET sample_r2_key = 'samples/missing' WHERE id = ?")
			.bind(gone)
			.run();
		for (const target of [id, gone]) {
			expect((await get(`/admin/alerts/${target}`)).text).toContain(
				"There is no sample of this error to show."
			);
		}
	});

	it("shows the request for a lone 5xx", async () => {
		const id = await incident({ sample: { method: "POST", route: "/orders/:id", status: 503 } });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("<strong>POST /orders/:id</strong> and it returned status 503");
		expect(text).not.toContain("<pre>");
	});

	it("still shows an alert that is not in the list", async () => {
		const id = await incident({ title: "Hidden by filter", service: "svc" });
		await seedService("svc2");
		const { res, text } = await get(`/admin/alerts/${id}?service=svc2`);
		expect(res.status).toBe(200);
		expect(rows(text)).toEqual([]);
		expect(text).toContain('<h1 id="detail-title">Hidden by filter</h1>');
	});

	it("makes the alert the page's title and heading, without the count or filters", async () => {
		const id = await incident({ title: "TypeError in GET /orders/:id" });
		await incident({ title: "Other" });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("<title>TypeError in GET /orders/:id - Flarebell</title>");
		expect(text).toContain('<h1 id="detail-title">TypeError in GET /orders/:id</h1>');
		expect(text.match(/<h1/g)).toHaveLength(1);
		expect(text).toContain('<a class="skip" href="#alert">Skip to the alert</a>');
		expect(text).toContain('<section class="detail" id="alert" tabindex="0"');
		expect(text).not.toContain("to review</h1>");
		expect(text).toContain('<nav class="filters own" aria-label="Filter alerts">');
		expect(text).toContain('<a class="back" href="/admin/alerts">All alerts</a>');
		expect(rows(text).sort()).toEqual(["Other", "TypeError in GET /orders/:id"]);
	});

	it("tells each email result in words, newest first", async () => {
		const id = await incident();
		await email(id, "sent", { transition: "open", recipient: "a@x.test", at: T0 });
		await email(id, "failed", {
			transition: "still_firing",
			recipient: "b@x.test",
			error: "mailbox full",
			at: T0 + 60,
		});
		await email(id, "capped", { transition: "regressed", recipient: "c@x.test", at: T0 + 120 });
		await email(id, "sent", { transition: "resolved", recipient: "d@x.test", at: T0 + 180 });
		const { text } = await get(`/admin/alerts/${id}`);
		const emails = text.slice(text.indexOf('<ol class="happened">'));
		const order = ["d@x.test", "c@x.test", "b@x.test", "a@x.test"].map((e) => emails.indexOf(e));
		expect(order).toEqual([...order].sort((x, y) => x - y));
		expect(emails).toContain("<strong>New</strong>");
		expect(emails).toContain("<strong>Still failing</strong>");
		expect(emails).toContain("<strong>Back again</strong>");
		expect(emails).toContain("<strong>Resolved</strong>");
		expect(emails).toContain("<span>Sent</span>");
		expect(emails).toContain("<span>Failed: mailbox full</span>");
		expect(emails).toContain("<span>Held back by the hourly limit</span>");
	});

	it("says when no emails were sent", async () => {
		const id = await incident();
		expect((await get(`/admin/alerts/${id}`)).text).toContain(
			"No emails have been sent about this alert."
		);
	});

	it("answers an HTML 404 for unknown, other-org and never-emailed alerts", async () => {
		const other = await incident({ org: "other", service: "other-svc" });
		const observing = await incident({ state: "observing" });
		const expired = await incident({ state: "expired" });
		for (const id of ["nope", other, observing, expired]) {
			const { res, text } = await get(`/admin/alerts/${id}?state=acked`);
			expect(res.status).toBe(404);
			expect(res.headers.get("Content-Type")).toContain("text/html");
			expect(text).toContain("<h1>Alert not found</h1>");
			expect(text).toContain('<a href="/admin/alerts?state=acked">Back to all alerts</a>');
		}
	});

	it("leaves the JSON API alone", async () => {
		const id = await incident({ state: "observing" });
		const { res } = await get(`/admin/incidents/${id}`);
		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("application/json");
		expect((await get("/admin/incidents/nope")).res.status).toBe(404);
	});
});

describe("escaping", () => {
	it("escapes titles, messages, stacks, versions, recipients and email errors", async () => {
		const evil = "<img src=x onerror=alert(1)>";
		const id = await incident({
			title: `T ${evil}`,
			version: evil,
			sample: { method: "GET", status: 500, error: { name: evil, message: evil, stack: evil } },
		});
		await email(id, "failed", { error: evil, recipient: evil });
		for (const path of ["/admin/alerts", `/admin/alerts/${id}`]) {
			const { text } = await get(path);
			expect(text).not.toContain(evil);
			expect(text).toContain("&lt;img src=x onerror=alert(1)&gt;");
		}
	});
});

describe("alerts nobody was emailed about", () => {
	const REMINDERS = /reminder emails/i;

	it("says so on the list and the alert's page, which links to the app", async () => {
		const id = await incident();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain('<strong class="nobody">Nobody was emailed</strong>');
		expect(text).toContain("<strong>Nobody was emailed:</strong> no one");
		expect(text).toContain("no one on this app's team has confirmed");
		expect(text).toContain('href="/admin/apps/svc"');
		expect(text).not.toMatch(REMINDERS);
	});

	it("says an environment without emails is working as set", async () => {
		await confirm();
		const id = await incident({ environment: "staging" });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("Emails aren't sent for staging");
		expect(text).not.toContain("Nobody was emailed");
		expect(text).not.toMatch(REMINDERS);
	});

	it("keeps the reminder text when someone can be emailed", async () => {
		await confirm();
		const id = await incident();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toMatch(REMINDERS);
		expect(text).not.toContain("Nobody was emailed");
	});

	it("keeps the emails already sent when everyone has since left", async () => {
		const id = await incident();
		await email(id, "sent");
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).not.toContain("Nobody was emailed");
		expect(text).not.toMatch(REMINDERS);
	});

	it("doesn't say reminders have stopped after acknowledging", async () => {
		const id = await incident({ state: "acked" });
		const { text } = await get(`/admin/alerts/${id}?notice=acked`);
		expect(text).toContain("Acknowledged.");
		expect(text).not.toMatch(REMINDERS);
	});
});

describe("an action's address opened with GET", () => {
	const stored = (id: string) =>
		env.DB.prepare("SELECT state FROM incidents WHERE id = ?").bind(id).first("state");

	it.each(["ack", "resolve"])(
		"goes to the alert from %s, saying nothing changed",
		async (action) => {
			const id = await incident();
			const { res } = await get(`/admin/alerts/${id}/${action}?state=resolved&service=svc`);
			expect(res.status).toBe(303);
			const to = `/admin/alerts/${id}?state=resolved&service=svc&notice=signin`;
			expect(res.headers.get("Location")).toBe(to);
			expect((await get(to)).text).toContain("Nothing was changed.");
			expect(await stored(id)).toBe("open");
		}
	);

	it("says an unknown alert isn't found", async () => {
		const { res } = await get("/admin/alerts/gone/ack");
		const followed = await get(res.headers.get("Location") ?? "");
		expect(followed.res.status).toBe(404);
		expect(followed.text).toContain("Alert not found");
	});
});

describe("error counts", () => {
	afterEach(() => {
		vi.useRealTimers();
	});

	async function cameBack() {
		vi.useFakeTimers({ toFake: ["Date"] });
		vi.setSystemTime(T0 * 1000);
		await notifications.reset();
		const fingerprint = `counts-${nextId++}`;
		const stub = env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint));
		const record = (count: number) =>
			stub.record({
				incident: {
					orgId: "default",
					serviceId: "svc",
					serviceName: "svc",
					environment: "production",
					fingerprint,
					title: "Boom",
				},
				rule: { ...DEFAULT_RULE, count: 2 },
				muted: false,
				events: [{ count, timestamp: Math.floor(Date.now() / 1000) }],
			});
		await record(4);
		await stub.resolve();
		vi.setSystemTime((T0 + 60) * 1000);
		const { incidentId } = await record(2);
		return { id: incidentId, record };
	}

	const value = (html: string, label: string) =>
		html.match(new RegExp(`<dt>${label}</dt><dd>(.*?)</dd>`))?.[1];
	const STALE = "can be a few minutes old";
	const lede = (html: string) =>
		(html.match(/<p class="lede">([\s\S]*?)<\/p>/)?.[1] ?? "").replace(/<[^>]*>/g, "");

	it("counts from when the alert came back, as its email does", async () => {
		const { id } = await cameBack();
		const email = (await notifications.sent()).at(-1);
		expect(email).toMatchObject({ transition: "regressed", incident: { count: 2 } });

		const { text } = await get(`/admin/alerts/${id}`);
		expect(lede(text)).toContain("2 errors in under a minute");
		expect(value(text, "Errors since first seen")).toBe("6");
		expect(text).not.toContain(STALE);
		expect((await get("/admin/alerts")).text).toContain("<span>2 errors</span>");
	});

	it("shows Flarebell's fingerprint when the app sends none", async () => {
		const id = await incident();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(value(text, "Fingerprint")).toBe(id);
	});

	it("shows the app's own fingerprint in place of Flarebell's", async () => {
		const id = await incident();
		await env.DB.prepare("UPDATE incidents SET app_fingerprint = '<card>' WHERE id = ?")
			.bind(id)
			.run();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(value(text, "Fingerprint")).toBe("&lt;card&gt;");
		expect(text).not.toContain(`<dd>${id}</dd>`);
	});

	it("shows the current numbers before the database has them", async () => {
		const { id, record } = await cameBack();
		vi.setSystemTime((T0 + 180) * 1000);
		await record(500);
		const { text } = await get(`/admin/alerts/${id}`);
		expect(lede(text)).toContain("502 errors in 2 minutes");
		expect(value(text, "Errors since first seen")).toBe("506");
		expect(value(text, "Last seen")).toContain("14:05");
		const list = (await get("/admin/alerts?state=open")).text;
		expect(list).toContain("Counts and last seen times in the list can be a few minutes behind.");
	});

	it("shows the database's copy and says so when the alert can't be asked", async () => {
		const { id, record } = await cameBack();
		await record(500);
		const INCIDENT = {
			getByName: () => ({ numbers: () => Promise.reject(new Error("unavailable")) }),
		} as unknown as typeof env.INCIDENT;
		const detail = await getAlert(
			{ env: { ...env, INCIDENT }, orgId: "default", actor: "admin@x.test", access: "full" },
			id
		);
		expect(detail).toMatchObject({ count: 2, total: 6, behind: true });
	});

	it("says the numbers can be old when the alert has none saved", async () => {
		const id = await incident({ count: 3 });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(lede(text)).toContain("3 errors, the last one");
		expect(text).toContain(STALE);
		expect(value(text, "Errors since first seen")).toBeUndefined();
		expect((await get("/admin/alerts")).text).toContain("<span>3 errors</span>");
	});
});

describe("a reminder for a quiet alert", () => {
	it("is listed as still open", async () => {
		const id = await incident();
		await email(id, "sent", { transition: "still_open" });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("<summary>Reminder, 1 person emailed");
		expect(text).toContain("<strong>Still open</strong>");
	});
});

describe("how an alert ended", () => {
	const ended = async (at: number | null, by: string | null) => {
		const id = await incident({ state: "resolved" });
		await env.DB.prepare("UPDATE incidents SET resolved_at = ?, resolved_by = ? WHERE id = ?")
			.bind(at, by, id)
			.run();
		return id;
	};

	it.each([
		["a person resolved it", T0, "sam@x.test", "Resolved by sam@x.test"],
		["it went quiet", T0, null, "Went quiet"],
		["it was resolved before the upgrade", null, null, "Resolved"],
	])("says so when %s", async (_, at, by, words) => {
		const id = await ended(at, by);
		expect((await get("/admin/alerts?state=resolved")).text).toContain(
			`<span class="state">${words}</span>`
		);
		const page = (await get(`/admin/alerts/${id}`)).text;
		expect(page.replace(/<[^>]*>/g, "")).toContain(at === null ? "Resolved. " : `${words} `);
	});

	it("names the person who pressed the button", async () => {
		const { id } = await alive();
		await post(`/admin/alerts/${id}/resolve`);
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("Resolved by admin@x.test <time");
	});
});

describe("the hint under Acknowledge", () => {
	const BY_ITSELF = "still resolves by itself";

	it.each([true, false])("with automatic resolving %s", async (autoResolve) => {
		const { id } = await alive({ autoResolve });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain('id="actions-note"');
		expect(text.includes(BY_ITSELF)).toBe(autoResolve);
	});

	it("promises nothing when the alert can't be asked", async () => {
		const id = await incident();
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain('id="actions-note"');
		expect(text).not.toContain(BY_ITSELF);
	});
});

async function alive(rule: Partial<RuleConfig> = {}) {
	const fingerprint = `alive-${nextId++}`;
	const stub = env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint));
	const { incidentId } = await stub.record({
		incident: {
			orgId: "default",
			serviceId: "svc",
			serviceName: "svc",
			environment: "production",
			fingerprint,
			title: "Boom",
		},
		rule: { ...DEFAULT_RULE, count: 1, ...rule },
		muted: false,
		events: [{ count: 1, timestamp: Math.floor(Date.now() / 1000) }],
	});
	return { id: incidentId, stub };
}

describe("the sentence about an alert", () => {
	const told = (overrides: Partial<Parameters<typeof sentence>[0]> = {}) =>
		String(
			sentence(
				{
					state: "open",
					count: 312,
					since: T0 - 27 * 60,
					last_seen_at: T0 - 2 * 60,
					resolved_at: null,
					resolved_by: null,
					resolve_after_min: 30,
					activity: [],
					...overrides,
				},
				T0
			)
		).replace(/<[^>]*>/g, "");
	const quiet = { since: T0 - 5 * 3600 - 25 * 60, last_seen_at: T0 - 5 * 3600 };
	const ack = { actor: "sam@x.test", action: "incident.ack", at: T0 - 600 } as const;

	it.each([
		["failing", {}, "Failing now. 312 errors in 25 minutes, the last one 2 minutes ago."],
		[
			"back again",
			{ state: "regressed" },
			"Failing again after being resolved. 312 errors in 25 minutes, the last one 2 minutes ago.",
		],
		["quiet", quiet, "Quiet for 5 hours. 312 errors in 25 minutes, the last one 5 hours ago."],
		[
			"back again and quiet",
			{ state: "regressed", ...quiet },
			"Back again after being resolved, and quiet for 5 hours. 312 errors in 25 minutes, the last one 5 hours ago.",
		],
		["one error", { count: 1 }, "Failing now. It failed once, 2 minutes ago."],
		[
			"all at once",
			{ since: T0 - 2 * 60 },
			"Failing now. 312 errors in under a minute, the last one 2 minutes ago.",
		],
		[
			"of unknown length",
			{ since: undefined },
			"Failing now. 312 errors, the last one 2 minutes ago.",
		],
		[
			"acknowledged",
			{ state: "acked", activity: [ack] },
			"Failing now. 312 errors in 25 minutes, the last one 2 minutes ago. Acknowledged by sam@x.test 10 minutes ago.",
		],
		[
			"acknowledged with no record of who",
			{ state: "acked" },
			"Failing now. 312 errors in 25 minutes, the last one 2 minutes ago. Acknowledged.",
		],
		[
			"gone quiet",
			{ state: "resolved", resolved_at: T0 - 7200 },
			"Went quiet 2 hours ago. 312 errors in 25 minutes.",
		],
		[
			"resolved by a person",
			{ state: "resolved", resolved_at: T0 - 7200, resolved_by: "sam@x.test", count: 1 },
			"Resolved by sam@x.test 2 hours ago. It failed once.",
		],
		[
			"resolved before the upgrade",
			{ state: "resolved" },
			"Resolved. 312 errors in 25 minutes, the last one 2 minutes ago.",
		],
	] as const)("says so when it is %s", (_, overrides, words) => {
		expect(told(overrides as Partial<Parameters<typeof sentence>[0]>)).toBe(words);
	});
});

describe("what happened", () => {
	async function sent(
		id: string,
		message: string,
		transition: string,
		at: number,
		results: ("sent" | "failed" | "capped")[] = ["sent"]
	) {
		await env.DB.batch(
			results.map((status, i) =>
				env.DB.prepare(
					`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
					VALUES (?, 'default', ?, ?, ?, ?, ?, ?)`
				).bind(crypto.randomUUID(), id, message, `p${i}@x.test`, transition, status, at)
			)
		);
	}
	const happened = async (id: string) => {
		const { text } = await get(`/admin/alerts/${id}`);
		const after = text.slice(text.indexOf("<h3>What happened</h3>"));
		const lines = [
			...after.matchAll(/<summary>([\s\S]*?)<\/summary>|<li class="action">(.*?)<\/li>/g),
		];
		return {
			text: after,
			lines: lines.map((m) => (m[1] ?? m[2]).replace(/<[^>]*>/g, "")),
		};
	};
	const MIN = 60;

	it("joins emails and actions, newest first, with reminders in a row as one line", async () => {
		const id = await incident({ state: "acked" });
		await sent(id, "m1", "open", T0, ["sent", "sent"]);
		await sent(id, "m2", "still_firing", T0 + 30 * MIN, ["sent", "sent"]);
		await sent(id, "m3", "still_open", T0 + 90 * MIN, ["sent", "failed"]);
		await sent(id, "m4", "still_firing", T0 + 24 * 60 * MIN, ["capped"]);
		await env.DB.prepare(
			"INSERT INTO audit_log (id, org_id, actor, action, target, at) VALUES ('h1', 'default', 'sam', 'incident.ack', ?, ?)"
		)
			.bind(id, T0 + 25 * 60 * MIN)
			.run();
		await sent(id, "m5", "still_firing", T0 + 26 * 60 * MIN);
		const { lines, text } = await happened(id);
		expect(lines).toEqual([
			"Reminder, 1 person emailed, 19 Dec 2026, 16:02",
			"Acknowledged by sam, 19 Dec 2026, 15:02",
			"3 reminders emailed, 18 Dec 2026, 14:32 to 19 Dec 2026, 14:02 1 failed, 1 held back by the hourly limit",
			"Alert opened, 2 people emailed, 18 Dec 2026, 14:02",
		]);
		expect(text.match(/<details>/g)).toHaveLength(3);
		expect(text).toContain('<strong class="problem">1 failed, 1 held back');
		expect(text.match(/<span>To p\d@x\.test<\/span>/g)).toHaveLength(8);
	});

	it("gives a run within one day one date", async () => {
		const id = await incident();
		await sent(id, "m1", "still_firing", T0);
		await sent(id, "m2", "still_firing", T0 + 45 * MIN);
		expect((await happened(id)).lines).toEqual([
			"2 reminders emailed, 18 Dec 2026, 14:02 to 14:47",
		]);
	});

	it.each([
		["back again", "regressed", ["sent"], "Alert back again, 1 person emailed"],
		["resolved", "resolved", ["sent"], "Alert resolved, 1 person emailed"],
		[
			"failed for everyone",
			"open",
			["failed", "failed"],
			"Alert opened, nobody emailed, 18 Dec 2026, 14:02 2 failed",
		],
	] as const)("names an email that is %s", async (_, transition, results, words) => {
		const id = await incident();
		await sent(id, "m1", transition, T0, [...results]);
		expect((await happened(id)).lines[0]).toContain(words);
	});

	it("says which emails are waiting to be sent", async () => {
		const id = await incident();
		await sent(id, "m1", "open", T0, ["failed"]);
		await env.DB.prepare("UPDATE notifications SET missed_since = sent_at WHERE incident_id = ?")
			.bind(id)
			.run();
		expect((await happened(id)).lines[0]).toMatch(/nobody emailed, .+ 1 waiting to be sent/);
	});

	it("says when the list of emails was cut", async () => {
		const id = await incident();
		for (let i = 0; i < 100; i++) await sent(id, `m${i}`, "still_firing", T0 + i);
		expect((await happened(id)).text).not.toContain("Only the latest");
		await sent(id, "m100", "open", T0 - 1);
		const { text, lines } = await happened(id);
		expect(text).toContain("<p>Only the latest 100 emails are shown.</p>");
		expect(lines).toHaveLength(1);
	});
});

describe("the details of an alert", () => {
	it("links the app, and gives the request and the version's tag", async () => {
		const fingerprint = `details-${nextId++}`;
		const stub = env.INCIDENT.getByName(incidentName("default", "svc", "production", fingerprint));
		const { incidentId } = await stub.record({
			incident: {
				orgId: "default",
				serviceId: "svc",
				serviceName: "svc",
				environment: "production",
				fingerprint,
				title: "Boom",
			},
			rule: { ...DEFAULT_RULE, count: 1 },
			muted: false,
			events: [
				{
					count: 1,
					timestamp: Math.floor(Date.now() / 1000),
					version: { id: "a1b2c3", tag: "v2.4.0" },
				},
			],
		});
		const { text } = await get(`/admin/alerts/${incidentId}`);
		expect(text).toContain('<dt>App</dt><dd><a href="/admin/apps/svc">svc</a></dd>');
		expect(text).toContain("<dt>First seen on version</dt><dd>v2.4.0 (a1b2c3)</dd>");
		expect(text).not.toContain("<dt>Service</dt>");

		const id = await incident({
			version: "ver-1",
			environment: "staging",
			sample: {
				method: "GET",
				route: "/orders/:id",
				status: 500,
				error: { name: "Error", message: "boom" },
			},
		});
		const seeded = (await get(`/admin/alerts/${id}`)).text;
		expect(seeded).toContain("<dt>Request</dt><dd>GET /orders/:id, status 500</dd>");
		expect(seeded).toContain("<dt>First seen on version</dt><dd>ver-1</dd>");
		expect(seeded).toContain('<a href="/admin/apps/svc">svc</a> (staging)</dd>');
	});

	it("doesn't promise an email for an app that sends none", async () => {
		const id = await incident({ environment: "staging" });
		const { text } = await get(`/admin/alerts/${id}`);
		expect(text).toContain("Acknowledge records that you&#39;ve seen it.");
		expect(text).toContain("If the error comes back, the alert reopens.");
	});
});
