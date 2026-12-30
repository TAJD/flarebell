import {
	createExecutionContext,
	env,
	runInDurableObject,
	waitOnExecutionContext,
} from "cloudflare:test";
import { ErrorEventSchema, fingerprint } from "@flarebell/shared";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { recordEvents } from "../src/consumer";
import type { AuditLogRow } from "../src/db/schema";
import type { Env } from "../src/env";
import worker from "../src/index";
import { emails, notifications } from "./helpers";

const ISSUER = "https://team.cloudflareaccess.com";
const ADMIN = "admin@x.test";

let keys: CryptoKeyPair;
let otherKeys: CryptoKeyPair;
let token: string;
let nextName = 0;

const name = (prefix: string) => `${prefix}-${nextName++}`;

function sign(
	claims: Record<string, unknown> = { email: ADMIN },
	{ issuer = ISSUER, audience = "flarebell-admin", expires = "1h", key = keys.privateKey } = {}
) {
	return new SignJWT(claims)
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(issuer)
		.setAudience(audience)
		.setExpirationTime(expires)
		.sign(key);
}

async function request(path: string, init: RequestInit = {}, testEnv: Env = env) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(new Request(`https://flarebell.test${path}`, init), testEnv, ctx);
	await waitOnExecutionContext(ctx);
	return res;
}

async function api(method: string, path: string, body?: unknown, testEnv: Env = env) {
	const headers: Record<string, string> = { "Cf-Access-Jwt-Assertion": token };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	const res = await request(
		`/admin${path}`,
		{ method, headers, body: body === undefined ? undefined : JSON.stringify(body) },
		testEnv
	);
	const text = await res.text();
	// biome-ignore lint/suspicious/noExplicitAny: response shapes are what the tests check
	return { status: res.status, body: (text ? JSON.parse(text) : null) as any };
}

const createTeam = async () => (await api("POST", "/teams", { name: name("team") })).body;
const createService = async (extra: object = {}) => {
	const team = await createTeam();
	const input = { name: name("service"), teamId: team.id, ...extra };
	return (await api("POST", "/services", input)).body;
};

const auditFor = async (target: string) =>
	(
		await env.DB.prepare("SELECT * FROM audit_log WHERE target = ? ORDER BY rowid")
			.bind(target)
			.all<AuditLogRow>()
	).results.map(({ actor, action }) => ({ actor, action }));

async function confirmationPath(email: string): Promise<string> {
	const received = (await emails.sent()).filter((e) => e.to === email);
	const link = received.at(-1)?.text.match(/Confirm my address: (\S+)/)?.[1] as string;
	return new URL(link).pathname;
}

const failWith = (code: string) =>
	({
		...env,
		EMAIL: { send: () => Promise.reject(Object.assign(new Error("secret detail"), { code })) },
	}) as unknown as Env;

beforeAll(async () => {
	keys = await generateKeyPair("RS256");
	otherKeys = await generateKeyPair("RS256");
	token = await sign();
});
beforeEach(async () => {
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	vi.spyOn(globalThis, "fetch").mockImplementation(async (input) =>
		String(input) === `${ISSUER}/cdn-cgi/access/certs`
			? Response.json({ keys: [jwk] })
			: new Response("down", { status: 500 })
	);
	await emails.reset();
	await notifications.reset();
});
afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("Cloudflare Access", () => {
	const teams = (jwt?: string, testEnv?: Env) =>
		request("/admin/teams", jwt ? { headers: { "Cf-Access-Jwt-Assertion": jwt } } : {}, testEnv);

	it.each<[string, () => Promise<string> | undefined]>([
		["no token", () => undefined],
		["garbage", async () => "not.a.jwt"],
		["another signer", () => sign(undefined, { key: otherKeys.privateKey })],
		["another application", () => sign(undefined, { audience: "some-other-app" })],
		["another issuer", () => sign(undefined, { issuer: "https://evil.cloudflareaccess.com" })],
		["an expired token", () => sign(undefined, { expires: "-1m" })],
		["a token that names nobody", () => sign({})],
	])("rejects %s", async (_, makeToken) => {
		const res = await teams(await makeToken());
		expect(res.status).toBe(401);
		expect(await res.json()).toEqual({ error: "Unauthorized" });
	});

	it("rejects an unsigned token", async () => {
		const encode = (value: object) => btoa(JSON.stringify(value)).replace(/=/g, "");
		const claims = { email: ADMIN, iss: ISSUER, aud: "flarebell-admin", exp: 9_999_999_999 };
		expect((await teams(`${encode({ alg: "none" })}.${encode(claims)}.`)).status).toBe(401);
	});

	it("accepts a service token and records its name", async () => {
		const jwt = await sign({ common_name: "ci.access" });
		const res = await request("/admin/teams", {
			method: "POST",
			headers: { "Cf-Access-Jwt-Assertion": jwt, "Content-Type": "application/json" },
			body: JSON.stringify({ name: name("team") }),
		});
		const { id } = await res.json<{ id: string }>();
		expect(await auditFor(id)).toEqual([
			{ actor: "service-token:ci.access", action: "team.create" },
		]);
	});

	it("stays closed until Access is configured", async () => {
		expect((await teams(token, { ...env, ACCESS_AUD: "" })).status).toBe(503);
		expect((await teams(token, { ...env, ACCESS_TEAM_DOMAIN: "" })).status).toBe(503);
	});

	it("answers 503, not 401, when the signing keys can't be fetched", async () => {
		const domain = "unreachable.cloudflareaccess.com";
		const jwt = await sign(undefined, { issuer: `https://${domain}` });
		expect((await teams(jwt, { ...env, ACCESS_TEAM_DOMAIN: domain })).status).toBe(503);
	});

	it("covers every admin path, even unknown ones", async () => {
		expect((await request("/admin/nope")).status).toBe(401);
		expect((await api("GET", "/nope")).status).toBe(404);
	});
});

describe("teams", () => {
	it("creates, reads, renames, lists and deletes", async () => {
		const team = await createTeam();
		expect(team).toEqual({
			id: expect.any(String),
			name: expect.any(String),
			createdAt: expect.any(Number),
			updatedAt: expect.any(Number),
		});
		expect((await api("GET", `/teams/${team.id}`)).body).toEqual(team);
		const renamed = name("renamed");
		expect((await api("PATCH", `/teams/${team.id}`, { name: renamed })).body.name).toBe(renamed);
		expect((await api("GET", "/teams")).body.teams.map((t: { name: string }) => t.name)).toContain(
			renamed
		);
		await api("POST", `/teams/${team.id}/members`, { email: "gone@x.test" });
		expect(await api("DELETE", `/teams/${team.id}`)).toEqual({ status: 204, body: null });
		expect((await api("GET", `/teams/${team.id}`)).status).toBe(404);
		expect(await auditFor(team.id)).toEqual(
			["team.create", "team.update", "team.delete"].map((action) => ({ actor: ADMIN, action }))
		);
	});

	it("refuses a duplicate name, and deleting a team that owns services", async () => {
		const service = await createService();
		const { body: team } = await api("GET", `/teams/${service.teamId}`);
		expect(await api("POST", "/teams", { name: team.name })).toEqual({
			status: 409,
			body: { error: "A team with this name already exists" },
		});
		expect((await api("DELETE", `/teams/${team.id}`)).status).toBe(409);
	});
});

describe("input", () => {
	it("names the fields that are wrong", async () => {
		const { status, body } = await api("POST", "/teams", { name: "", colour: "red" });
		expect(status).toBe(400);
		expect(body.error).toBe("Validation failed");
		expect(body.issues.map((i: { field: string }) => i.field)).toContain("name");
	});

	it("only takes a JSON object sent as JSON, so another site's form can't post here", async () => {
		const post = (contentType: string, body: string) =>
			request("/admin/teams", {
				method: "POST",
				headers: { "Cf-Access-Jwt-Assertion": token, "Content-Type": contentType },
				body,
			});
		expect((await post("text/plain", '{"name":"x"}')).status).toBe(400);
		expect((await post("application/json", "{")).status).toBe(400);
		expect((await post("application/json", "[]")).status).toBe(400);
	});

	it("doesn't let the body override an id from the path", async () => {
		const [a, b] = [await createTeam(), await createTeam()];
		await api("PATCH", `/teams/${a.id}`, { teamId: b.id, name: name("renamed") });
		expect((await api("GET", `/teams/${b.id}`)).body).toEqual(b);
	});
});

describe("members", () => {
	it("only alerts a member after they press the button on the confirmation page", async () => {
		const team = await createTeam();
		const { status, body } = await api("POST", `/teams/${team.id}/members`, {
			email: " New@X.test ",
		});
		expect(status).toBe(201);
		expect(body).toMatchObject({
			email: "new@x.test",
			verifiedAt: null,
			confirmation: { sent: true },
		});
		expect(JSON.stringify(body)).not.toContain("hash");

		const member = `/teams/${team.id}/members/${body.id}`;
		const path = await confirmationPath("new@x.test");
		const page = await request(path);
		expect(page.status).toBe(200);
		expect(page.headers.get("Content-Security-Policy")).toContain("default-src 'none'");
		expect(page.headers.get("Cache-Control")).toBe("no-store");
		expect(await page.text()).toContain(`<strong>${team.name}</strong>`);
		expect((await api("GET", member)).body.verifiedAt).toBeNull();

		expect(await (await request(path, { method: "POST" })).text()).toContain("confirmed");
		expect((await api("GET", member)).body.verifiedAt).toEqual(expect.any(Number));
		expect(await (await request(path)).text()).toContain("confirmed");
		await request(path, { method: "POST" });
		expect(await auditFor(body.id)).toEqual([
			{ actor: ADMIN, action: "member.add" },
			{ actor: "new@x.test", action: "member.confirm" },
		]);
	});

	const seedIncident = (
		serviceId: string,
		state: string,
		title: string,
		environment = "production"
	) =>
		env.DB.prepare(
			`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
				count, first_seen_at, last_seen_at, updated_at)
			VALUES (?, 'default', ?, ?, ?, ?, ?, 7, 1, 1, 1)`
		)
			.bind(crypto.randomUUID(), serviceId, environment, title, title, state)
			.run();

	const joinTeam = async (teamId: string, email: string) => {
		await api("POST", `/teams/${teamId}/members`, { email });
		const path = await confirmationPath(email);
		await emails.reset();
		return path;
	};

	it("sends one email listing the team's open alerts when someone confirms", async () => {
		const service = await createService();
		await seedIncident(service.id, "open", "Open one");
		await seedIncident(service.id, "acked", "Acked one");
		await seedIncident(service.id, "regressed", "Back one");
		await seedIncident(service.id, "resolved", "Ended one");
		await seedIncident(service.id, "observing", "Quiet one");
		await seedIncident(service.id, "open", "Muted one", "staging");
		await seedIncident((await createService()).id, "open", "Other team's one");

		const path = await joinTeam(service.teamId, "late@x.test");
		await Promise.all([request(path, { method: "POST" }), request(path, { method: "POST" })]);
		await request(path, { method: "POST" });

		const sent = await emails.sent();
		expect(sent.map((e) => e.to)).toEqual(["late@x.test"]);
		expect(sent[0].subject).toMatch(/^3 alerts are already open for team/);
		for (const title of ["Open one", "Acked one", "Back one"]) {
			expect(sent[0].text).toContain(title);
		}
		expect(sent[0].text).not.toMatch(/Ended one|Quiet one|Muted one|Other team's one/);
		expect(sent[0].text).toContain("/admin/alerts/");
	});

	it("sends nothing on confirming when no alert is open", async () => {
		const service = await createService();
		await request(await joinTeam(service.teamId, "calm@x.test"), { method: "POST" });
		expect(await emails.sent()).toEqual([]);
	});

	it("still confirms someone when the open alerts can't be emailed", async () => {
		const service = await createService();
		await seedIncident(service.id, "open", "Open one");
		const path = await joinTeam(service.teamId, "bounce@x.test");
		const res = await request(path, { method: "POST" }, failWith("E_DELIVERY_FAILED"));
		expect(res.status).toBe(200);
		expect(await res.text()).toContain("confirmed");
	});

	describe("someone who has confirmed on another team", () => {
		const confirmed = async (email: string) => {
			const team = await createTeam();
			const { body } = await api("POST", `/teams/${team.id}/members`, { email });
			await request(await confirmationPath(email), { method: "POST" });
			await emails.reset();
			return `/teams/${team.id}/members/${body.id}`;
		};

		it("gets alerts at once, and one email that also lists the open ones", async () => {
			await confirmed("known@x.test");
			const service = await createService();
			await seedIncident(service.id, "open", "Open <one>");
			const { status, body } = await api("POST", `/teams/${service.teamId}/members`, {
				email: "Known@x.test",
			});
			expect(status).toBe(201);
			expect(body).toMatchObject({ verifiedAt: expect.any(Number), welcome: { sent: true } });
			expect(body).not.toHaveProperty("confirmation");

			const sent = await emails.sent();
			expect(sent.map((email) => email.to)).toEqual(["known@x.test"]);
			expect(sent[0].subject).toMatch(/^You've been added to team-/);
			expect(sent[0].text).toMatch(/You got this because you're on team-.*\/admin\/team\/\S+\s*$/);
			expect(sent[0].text).toContain(`Its apps: ${service.name}.`);
			expect(sent[0].text).toContain("1 alert is already open:");
			expect(sent[0].text).toContain("Open <one>");
			expect(sent[0].text).not.toContain("/verify/");
			expect(sent[0].html).toContain("Open &#60;one&#62;");
		});

		it("is told how many more apps and alerts there are when there are many", async () => {
			await confirmed("busy@x.test");
			const service = await createService();
			for (let i = 0; i < 6; i++) {
				await api("POST", "/services", { name: name("more"), teamId: service.teamId });
			}
			await env.DB.prepare(
				`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
				INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
					count, first_seen_at, last_seen_at, updated_at)
				SELECT ?1 || i, 'default', ?1, 'production', 'f' || i, 'T', 'open', 7, 1, 1, 1 FROM n`
			)
				.bind(service.id)
				.run();
			await api("POST", `/teams/${service.teamId}/members`, { email: "busy@x.test" });
			const [{ text }] = await emails.sent();
			expect(text).toContain("and 2 more.");
			expect(text.match(/\/admin\/alerts\//g)).toHaveLength(50);
			expect(text).toContain("And 10 more.");
		});

		it("has to confirm again once they are on no team, or if only another org knows them", async () => {
			const member = await confirmed("left@x.test");
			await api("DELETE", member);
			await env.DB.batch([
				env.DB.prepare(
					"INSERT INTO teams (id, org_id, name, created_at, updated_at) VALUES ('t-far', 'far', 'Far', 1, 1)"
				),
				env.DB.prepare(
					`INSERT INTO team_members (id, org_id, team_id, email, verified_at, created_at)
					VALUES ('m-far', 'far', 't-far', 'left@x.test', 1, 1)`
				),
			]);
			const team = await createTeam();
			const { body } = await api("POST", `/teams/${team.id}/members`, { email: "left@x.test" });
			expect(body).toMatchObject({ verifiedAt: null, confirmation: { sent: true } });
		});

		it("still gets alerts when the email that says so fails", async () => {
			vi.spyOn(console, "error").mockImplementation(() => {});
			await confirmed("untold@x.test");
			const team = await createTeam();
			const { body } = await api(
				"POST",
				`/teams/${team.id}/members`,
				{ email: "untold@x.test" },
				failWith("E_DELIVERY_FAILED")
			);
			expect(body).toMatchObject({
				verifiedAt: expect.any(Number),
				welcome: { sent: false, error: "The email that tells them could not be sent." },
			});
		});
	});

	it("confirms once for every team that waits, with one email about them all", async () => {
		const [one, two] = [await createService(), await createService()];
		await seedIncident(one.id, "open", "First team's");
		await seedIncident(two.id, "open", "Second team's");
		const first = await joinTeam(one.teamId, "both@x.test");
		const { body } = await api("POST", `/teams/${two.teamId}/members`, { email: "both@x.test" });
		const other = await joinTeam(one.teamId, "someone-else@x.test");
		await Promise.all([request(first, { method: "POST" }), request(first, { method: "POST" })]);

		const member = await api("GET", `/teams/${two.teamId}/members/${body.id}`);
		expect(member.body.verifiedAt).toEqual(expect.any(Number));
		expect(await auditFor(body.id)).toEqual([
			{ actor: ADMIN, action: "member.add" },
			{ actor: "both@x.test", action: "member.confirm" },
		]);
		const sent = await emails.sent();
		expect(sent.map((email) => email.to)).toEqual(["both@x.test"]);
		expect(sent[0].text).toContain("First team's");
		expect(sent[0].text).toContain("Second team's");
		expect(await (await request(other)).text()).toContain("Get error alerts by email?");
	});

	it("turns away a link that is unknown, expired or replaced", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const team = await createTeam();
		const { body } = await api("POST", `/teams/${team.id}/members`, { email: "slow@x.test" });
		const member = `/teams/${team.id}/members/${body.id}`;
		const first = await confirmationPath("slow@x.test");
		expect((await request("/verify/unknown")).status).toBe(404);

		vi.setSystemTime(Date.now() + 61_000);
		expect((await api("PATCH", member, {})).body.confirmation).toEqual({ sent: true });
		const second = await confirmationPath("slow@x.test");
		expect((await request(first, { method: "POST" })).status).toBe(404);

		vi.setSystemTime(Date.now() + 7 * 24 * 3600 * 1000);
		const expired = await request(second, { method: "POST" });
		expect(expired.status).toBe(404);
		expect(await expired.text()).toContain("This link no longer works");
	});

	it("refuses to change an address, so that nobody's alerts stop", async () => {
		const team = await createTeam();
		const { body } = await api("POST", `/teams/${team.id}/members`, { email: "old@x.test" });
		const member = `/teams/${team.id}/members/${body.id}`;
		await request(await confirmationPath("old@x.test"), { method: "POST" });
		await emails.reset();

		const refused = await api("PATCH", member, { email: "changed@x.test" });
		expect(refused.status).toBe(400);
		expect(JSON.stringify(refused.body)).toContain(
			"Add the new address, wait for it to be confirmed"
		);
		expect((await api("GET", member)).body).toMatchObject({
			email: "old@x.test",
			verifiedAt: expect.any(Number),
		});
		expect((await api("PATCH", member, {})).body).not.toHaveProperty("confirmation");
		expect(await emails.sent()).toEqual([]);
	});

	it("sends someone at most one link a minute, however many requests arrive", async () => {
		vi.useFakeTimers({ toFake: ["Date"] });
		const start = Date.now();
		const team = await createTeam();
		const { body } = await api("POST", `/teams/${team.id}/members`, { email: "often@x.test" });
		const member = `/teams/${team.id}/members/${body.id}`;
		const first = await confirmationPath("often@x.test");

		vi.setSystemTime(start + 20_000);
		const soon = await api("PATCH", member, {});
		expect(soon.status).toBe(409);
		expect(soon.body.error).toContain("it still works. Send a new one a minute after it.");
		expect((await request(first)).status).toBe(200);

		vi.setSystemTime(start + 61_000);
		await emails.reset();
		const answers = await Promise.all([1, 2, 3, 4].map(() => api("PATCH", member, {})));
		expect(answers.map(({ status }) => status).sort()).toEqual([200, 409, 409, 409]);
		expect(await emails.sent()).toHaveLength(1);
		expect((await request(await confirmationPath("often@x.test"))).status).toBe(200);
		expect(await auditFor(body.id)).toHaveLength(2);
	});

	it("lists and removes members, and refuses duplicates", async () => {
		const team = await createTeam();
		const members = `/teams/${team.id}/members`;
		const { body } = await api("POST", members, { email: "dup@x.test" });
		expect((await api("POST", members, { email: "DUP@x.test" })).status).toBe(409);
		expect((await api("GET", members)).body.members).toHaveLength(1);
		expect((await api("DELETE", `${members}/${body.id}`)).status).toBe(204);
		expect((await api("GET", members)).body.members).toEqual([]);
		expect((await api("GET", `/teams/${(await createTeam()).id}/members/${body.id}`)).status).toBe(
			404
		);
	});

	it("explains a Free plan rejection, and never passes on raw error text", async () => {
		const team = await createTeam();
		const add = (email: string, code: string) =>
			api("POST", `/teams/${team.id}/members`, { email }, failWith(code));
		const restricted = await add("free@x.test", "E_RECIPIENT_PLAN_RESTRICTED");
		expect(restricted.status).toBe(201);
		expect(restricted.body.confirmation.error).toContain("destination address");
		const other = await add("other@x.test", "E_INTERNAL");
		expect(other.body.confirmation).toEqual({
			sent: false,
			error: "The confirmation email could not be sent.",
		});
	});

	it("escapes the team name on the confirmation page", async () => {
		const { body: team } = await api("POST", "/teams", { name: "<script>alert(1)</script>" });
		await api("POST", `/teams/${team.id}/members`, { email: "xss@x.test" });
		const page = await (await request(await confirmationPath("xss@x.test"))).text();
		expect(page).not.toContain("<script>");
		expect(page).toContain("&lt;script&gt;");
	});
});

describe("app names that differ only in capitals", () => {
	const taken = { status: 409, body: { error: "A service with this name already exists" } };

	it("are refused for a new app and for a renamed one", async () => {
		const { name: first, teamId } = await createService();
		const other = await createService();
		const shouted = first.toUpperCase();
		expect(await api("POST", "/services", { name: shouted, teamId })).toEqual(taken);
		expect(await api("PATCH", `/services/${other.id}`, { name: shouted })).toEqual(taken);
	});

	it("can replace the app's own name", async () => {
		const service = await createService();
		const shouted = service.name.toUpperCase();
		const { body } = await api("PATCH", `/services/${service.id}`, { name: shouted });
		expect(body.name).toBe(shouted);
	});

	it("don't stop other changes to two such apps from before", async () => {
		const [one, two] = [await createService(), await createService()];
		await env.DB.prepare("UPDATE services SET name = ? WHERE id = ?")
			.bind(one.name.toUpperCase(), two.id)
			.run();
		for (const { id } of [one, two]) {
			const changed = await api("PATCH", `/services/${id}`, { privacy: "masked" });
			expect(changed).toMatchObject({ status: 200, body: { privacy: "masked" } });
		}
		expect(await api("PATCH", `/services/${two.id}`, { name: one.name })).toEqual(taken);
	});
});

describe("services and rules", () => {
	const event = (service: string, overrides: object = {}) =>
		ErrorEventSchema.parse({ service, method: "GET", status: 500, route: "/x", ...overrides });

	it("creates, reads, updates and lists a service", async () => {
		const service = await createService();
		expect(service).toMatchObject({ workerScript: null, alertEnvironments: ["production"] });
		const path = `/services/${service.id}`;
		const { body: updated } = await api("PATCH", path, {
			workerScript: "my-worker",
			alertEnvironments: ["production", "staging"],
		});
		expect(updated).toMatchObject({
			name: service.name,
			workerScript: "my-worker",
			alertEnvironments: ["production", "staging"],
		});
		expect((await api("GET", path)).body).toEqual(updated);
		expect((await api("GET", "/services")).body.services).toContainEqual(updated);
		expect((await api("PATCH", path, { teamId: "nope" })).status).toBe(404);
		expect(
			(await api("POST", "/services", { name: service.name, teamId: service.teamId })).status
		).toBe(409);
	});

	it("sets an app's privacy level, with an audit entry", async () => {
		const service = await createService();
		expect(service).toMatchObject({ privacy: "standard" });
		const path = `/services/${service.id}`;
		expect((await api("PATCH", path, { privacy: "masked" })).body.privacy).toBe("masked");
		expect((await api("PATCH", path, { workerScript: "w" })).body.privacy).toBe("masked");
		expect((await api("PATCH", path, { privacy: "everything" })).status).toBe(400);
		expect(await auditFor(service.id)).toEqual(
			["service.create", "service.update", "service.update"].map((action) => ({
				actor: ADMIN,
				action,
			}))
		);
	});

	it("recognises a service as soon as it is created or renamed", async () => {
		const [created, renamed] = [name("early"), name("early")];
		expect(await recordEvents(env, [event(created), event(renamed)])).toEqual([true, true]);
		const service = await createService({ name: created });
		await recordEvents(env, [event(created)]);
		await api("PATCH", `/services/${service.id}`, { name: renamed });
		await recordEvents(env, [event(renamed, { route: "/y" })]);
		const { results } = await env.DB.prepare("SELECT title FROM incidents WHERE service_id = ?")
			.bind(service.id)
			.all();
		expect(results).toHaveLength(2);
	});

	it("applies a rule change to the next event", async () => {
		const service = await createService();
		await env.DB.prepare("UPDATE services SET first_alert = 'before' WHERE id = ?")
			.bind(service.id)
			.run();
		await recordEvents(env, [event(service.name)]);
		expect(await notifications.sent()).toEqual([]);

		const rules = `/services/${service.id}/rules`;
		const { status, body: rule } = await api("POST", rules, { count: 2 });
		expect(status).toBe(201);
		expect(rule).toMatchObject({ routePattern: null, count: 2, windowMin: 5, hourlyCap: 20 });
		await recordEvents(env, [event(service.name)]);
		expect(await notifications.sent()).toHaveLength(1);

		await api("PATCH", `${rules}/${rule.id}`, { enabled: false });
		await recordEvents(env, [event(service.name, { route: "/other", count: 50 })]);
		expect(await notifications.sent()).toHaveLength(1);

		expect((await api("DELETE", `${rules}/${rule.id}`)).status).toBe(204);
		await recordEvents(env, [event(service.name, { route: "/other" })]);
		expect(await notifications.sent()).toHaveLength(2);
		expect((await auditFor(rule.id)).map((a) => a.action)).toEqual([
			"rule.create",
			"rule.update",
			"rule.delete",
		]);
	});

	it("keeps the fields a rule update leaves out", async () => {
		const service = await createService();
		const rules = `/services/${service.id}/rules`;
		const input = {
			routePattern: "/api/*",
			count: 7,
			windowMin: 9,
			cooldownMin: 11,
			resolveAfterMin: 13,
			hourlyCap: 3,
			enabled: false,
		};
		const { body: rule } = await api("POST", rules, input);
		const { body: updated } = await api("PATCH", `${rules}/${rule.id}`, { windowMin: 10 });
		expect(updated).toMatchObject({ ...input, windowMin: 10 });
		expect((await api("GET", rules)).body.rules).toEqual([updated]);
	});

	it("resolves automatically unless the rule says otherwise", async () => {
		const rules = `/services/${(await createService()).id}/rules`;
		const { body: rule } = await api("POST", rules, {});
		expect(rule).toMatchObject({ autoResolve: true });
		const { body: off } = await api("PATCH", `${rules}/${rule.id}`, { autoResolve: false });
		expect(off).toMatchObject({ autoResolve: false });
		const { body: kept } = await api("PATCH", `${rules}/${rule.id}`, { windowMin: 10 });
		expect(kept).toMatchObject({ autoResolve: false });
		const created = await api("POST", rules, { routePattern: "/x", autoResolve: false });
		expect(created.body).toMatchObject({ autoResolve: false });
	});

	it.each([
		{ count: 0 },
		{ windowMin: 1.5 },
		{ routePattern: "*" },
		{ routePattern: "" },
		{ routePattern: "/a/*/b" },
		{ threshold: 5 },
		{ errorKind: "cron" },
	])("rejects the rule %j", async (input) => {
		const service = await createService();
		expect((await api("POST", `/services/${service.id}/rules`, input)).status).toBe(400);
	});

	it("allows one rule per route pattern", async () => {
		const rules = `/services/${(await createService()).id}/rules`;
		await api("POST", rules, {});
		expect((await api("POST", rules, {})).status).toBe(409);
		expect((await api("POST", rules, { routePattern: "/x" })).status).toBe(201);
	});

	it("keeps a rule for each kind of error, with its own settings", async () => {
		const rules = `/services/${(await createService()).id}/rules`;
		const wanted = [
			{ errorKind: "job", count: 1, cooldownMin: 1440, resolveAfterMin: 1560 },
			{ errorKind: "log", count: 10, cooldownMin: 60, resolveAfterMin: 120 },
			{ errorKind: "browser", count: 50, cooldownMin: 240, resolveAfterMin: 60 },
		];
		for (const input of wanted) {
			expect(await api("POST", rules, input)).toMatchObject({ status: 201, body: input });
		}
		const { body: workers } = await api("POST", rules, {
			errorKind: "job",
			routePattern: "Shop.Workers.*",
		});
		expect(workers).toMatchObject({ errorKind: "job", routePattern: "Shop.Workers.*" });
		expect((await api("GET", rules)).body.rules).toHaveLength(4);
	});

	it("allows one rule per kind and route pattern", async () => {
		const rules = `/services/${(await createService()).id}/rules`;
		const job = { errorKind: "job", routePattern: "Shop.Workers.*" };
		expect((await api("POST", rules, job)).status).toBe(201);
		expect((await api("POST", rules, job)).status).toBe(409);
		expect((await api("POST", rules, { errorKind: "job" })).status).toBe(201);
		expect((await api("POST", rules, { errorKind: "job" })).status).toBe(409);
		const { body: any } = await api("POST", rules, { routePattern: "Shop.Workers.*" });
		expect((await api("PATCH", `${rules}/${any.id}`, { errorKind: "job" })).status).toBe(409);
		expect((await api("PATCH", `${rules}/${any.id}`, { errorKind: "log" })).body).toMatchObject({
			errorKind: "log",
		});
	});

	it("deletes a service with everything that belongs to it, and its objects let go", async () => {
		const service = await createService();
		const path = `/services/${service.id}`;
		await api("POST", `${path}/rules`, { count: 1 });
		const e = event(service.name);
		await recordEvents(env, [e]);
		const object = env.INCIDENT.getByName(
			`default:${service.id}:production:${await fingerprint(e)}`
		);
		expect((await api("DELETE", path)).status).toBe(204);
		expect((await api("GET", path)).status).toBe(404);
		const left = await env.DB.prepare("SELECT 1 FROM incidents WHERE service_id = ?")
			.bind(service.id)
			.all();
		expect(left.results).toEqual([]);

		await object.ack();
		const state = await runInDurableObject(object, async (_, { storage }) => ({
			incident: storage.kv.get("incident"),
			alarm: await storage.getAlarm(),
		}));
		expect(state).toEqual({ incident: undefined, alarm: null });
	});
});

describe("integrations", () => {
	const pem = (der: ArrayBuffer | JsonWebKey, label: string) =>
		`-----BEGIN ${label}-----\n${btoa(String.fromCharCode(...new Uint8Array(der as ArrayBuffer)))
			.match(/.{1,64}/g)
			?.join("\n")}\n-----END ${label}-----\n`;

	async function publicKey(): Promise<string> {
		const pair = (await crypto.subtle.generateKey("Ed25519", true, [
			"sign",
			"verify",
		])) as CryptoKeyPair;
		return pem(await crypto.subtle.exportKey("spki", pair.publicKey), "PUBLIC KEY");
	}

	async function setup() {
		const service = await createService();
		const base = `/services/${service.id}/integrations`;
		const { body: integration } = await api("POST", base, { environment: "production" });
		return { service, base, integration, path: `${base}/${integration.id}` };
	}

	const auditActions = async (target: string) => (await auditFor(target)).map((a) => a.action);

	it("creates, reads, disables, lists and deletes an integration", async () => {
		const { service, base, integration, path } = await setup();
		expect(integration).toMatchObject({
			serviceId: service.id,
			environment: "production",
			enabled: true,
			keys: [],
		});
		const { body: updated } = await api("PATCH", path, { enabled: false });
		expect(updated).toMatchObject({ enabled: false });
		expect((await api("GET", path)).body).toEqual(updated);
		expect((await api("GET", base)).body).toEqual({ integrations: [updated] });
		expect((await api("DELETE", path)).status).toBe(204);
		expect((await api("GET", path)).status).toBe(404);
		expect((await api("GET", base)).body).toEqual({ integrations: [] });
		expect(await auditActions(integration.id)).toEqual([
			"integration.create",
			"integration.update",
			"integration.delete",
		]);
	});

	it("allows one integration per service and environment", async () => {
		const { base } = await setup();
		expect((await api("POST", base, { environment: "production" })).status).toBe(409);
		expect((await api("POST", base, { environment: "staging" })).status).toBe(201);
	});

	it.each([
		{},
		{ environment: "" },
		{ environment: "x".repeat(51) },
		{ environment: "a", extra: 1 },
	])("rejects the integration %j", async (input) => {
		const { base } = await setup();
		expect((await api("POST", base, input)).status).toBe(400);
	});

	it.each([{}, { enabled: "yes" }, { environment: "other" }])(
		"rejects the update %j",
		async (input) => {
			expect((await api("PATCH", (await setup()).path, input)).status).toBe(400);
		}
	);

	it("does not show an integration under another service or to an unknown one", async () => {
		const { path } = await setup();
		const other = await createService();
		const wrong = path.replace(/services\/[^/]+/, `services/${other.id}`);
		expect((await api("GET", wrong)).status).toBe(404);
		expect((await api("PATCH", wrong, { enabled: false })).status).toBe(404);
		expect((await api("DELETE", wrong)).status).toBe(404);
		expect((await api("POST", `${wrong}/keys`, { publicKey: await publicKey() })).status).toBe(404);
		expect((await api("GET", "/services/nope/integrations")).status).toBe(404);
		expect((await api("POST", "/services/nope/integrations", { environment: "a" })).status).toBe(
			404
		);
	});

	it("adds, shows and removes a key", async () => {
		const { path, integration } = await setup();
		const key = await publicKey();
		const { status, body } = await api("POST", `${path}/keys`, { publicKey: key });
		expect(status).toBe(201);
		expect(body).toMatchObject({ publicKey: key.trim() });
		expect((await api("GET", path)).body.keys).toEqual([body]);
		expect((await api("DELETE", `${path}/keys/${body.id}`)).status).toBe(204);
		expect((await api("DELETE", `${path}/keys/${body.id}`)).status).toBe(404);
		expect((await api("GET", path)).body.keys).toEqual([]);
		expect(await auditActions(body.id)).toEqual([
			"integration_key.create",
			"integration_key.delete",
		]);
		expect(integration.keys).toEqual([]);
	});

	it("treats the same key written differently as one key", async () => {
		const { path } = await setup();
		const key = await publicKey();
		expect((await api("POST", `${path}/keys`, { publicKey: key })).status).toBe(201);
		const reflowed = key.replace(/\n/g, "\r\n").trim();
		expect((await api("POST", `${path}/keys`, { publicKey: reflowed })).status).toBe(409);
		expect((await api("GET", path)).body.keys).toHaveLength(1);
	});

	it("allows the same key on different integrations", async () => {
		const { base, path } = await setup();
		const { body: staging } = await api("POST", base, { environment: "staging" });
		const key = await publicKey();
		expect((await api("POST", `${path}/keys`, { publicKey: key })).status).toBe(201);
		expect((await api("POST", `${base}/${staging.id}/keys`, { publicKey: key })).status).toBe(201);
	});

	it("allows two keys and refuses a third until one is removed", async () => {
		const { path } = await setup();
		const first = await api("POST", `${path}/keys`, { publicKey: await publicKey() });
		expect((await api("POST", `${path}/keys`, { publicKey: await publicKey() })).status).toBe(201);
		expect((await api("POST", `${path}/keys`, { publicKey: await publicKey() })).status).toBe(409);
		await api("DELETE", `${path}/keys/${first.body.id}`);
		expect((await api("POST", `${path}/keys`, { publicKey: await publicKey() })).status).toBe(201);
	});

	it("never lets parallel requests add a third key, or audit a key that wasn't added", async () => {
		const { path, integration } = await setup();
		const attempts = await Promise.all(
			Array.from({ length: 5 }, async () =>
				api("POST", `${path}/keys`, { publicKey: await publicKey() })
			)
		);
		expect(attempts.map((a) => a.status).sort()).toEqual([201, 201, 409, 409, 409]);
		expect((await api("GET", path)).body.keys).toHaveLength(2);
		const { results } = await env.DB.prepare(
			"SELECT 1 FROM audit_log WHERE action = 'integration_key.create' AND detail_json = ?"
		)
			.bind(JSON.stringify({ integrationId: integration.id }))
			.all();
		expect(results).toHaveLength(2);
	});

	it("refuses anything that isn't an Ed25519 public key, without repeating it", async () => {
		const { path } = await setup();
		const rsa = (await crypto.subtle.generateKey(
			{
				name: "RSASSA-PKCS1-v1_5",
				modulusLength: 2048,
				publicExponent: new Uint8Array([1, 0, 1]),
				hash: "SHA-256",
			},
			true,
			["sign"]
		)) as CryptoKeyPair;
		const ec = (await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, [
			"sign",
		])) as CryptoKeyPair;
		const ed = (await crypto.subtle.generateKey("Ed25519", true, ["sign"])) as CryptoKeyPair;
		const valid = await publicKey();
		const bodyOf = valid.split("\n")[1];
		const inputs = [
			pem(await crypto.subtle.exportKey("pkcs8", ed.privateKey), "PRIVATE KEY"),
			pem(await crypto.subtle.exportKey("spki", rsa.publicKey), "PUBLIC KEY"),
			pem(await crypto.subtle.exportKey("spki", ec.publicKey), "PUBLIC KEY"),
			"SECRET-GARBAGE-VALUE",
			"",
			valid.replace(bodyOf, "!!!!"),
			valid.replace(bodyOf, bodyOf.slice(0, 20)),
			`${valid}${"A".repeat(5000)}`,
		];
		const logged = vi.spyOn(console, "log");
		const errored = vi.spyOn(console, "error");
		const warned = vi.spyOn(console, "warn");
		for (const publicKey of inputs) {
			const { status, body } = await api("POST", `${path}/keys`, { publicKey });
			expect(status).toBe(400);
			expect(body.issues).toHaveLength(1);
			expect(body.issues[0].field).toBe("publicKey");
			const text = JSON.stringify(body);
			for (const secret of [publicKey.trim().split("\n")[1], publicKey.trim()]) {
				if (secret) expect(text).not.toContain(secret);
			}
		}
		expect((await api("POST", `${path}/keys`, { publicKey: 5 })).status).toBe(400);
		expect((await api("GET", path)).body.keys).toEqual([]);
		const output = JSON.stringify([logged, errored, warned].map((spy) => spy.mock.calls));
		expect(output).not.toContain("SECRET-GARBAGE-VALUE");
		expect(output).not.toContain("PRIVATE KEY");
	});

	it("keeps key material out of the audit log", async () => {
		const { path } = await setup();
		const key = await publicKey();
		const { body } = await api("POST", `${path}/keys`, { publicKey: key });
		const { results } = await env.DB.prepare("SELECT detail_json FROM audit_log WHERE target = ?")
			.bind(body.id)
			.all<{ detail_json: string }>();
		expect(results).toHaveLength(1);
		expect(results[0].detail_json).not.toContain(key.split("\n")[1]);
	});

	it("deletes an integration's keys with it", async () => {
		const { path, integration } = await setup();
		await api("POST", `${path}/keys`, { publicKey: await publicKey() });
		await api("DELETE", path);
		const keys = await env.DB.prepare("SELECT 1 FROM integration_keys WHERE integration_id = ?")
			.bind(integration.id)
			.all();
		expect(keys.results).toEqual([]);
	});

	it("deletes a service's integrations and keys with it, and no one else's", async () => {
		const { service, path } = await setup();
		await api("POST", `${path}/keys`, { publicKey: await publicKey() });
		const kept = await setup();
		await api("POST", `${kept.path}/keys`, { publicKey: await publicKey() });
		expect((await api("DELETE", `/services/${service.id}`)).status).toBe(204);

		const count = async (table: string, column: string, id: string) =>
			(
				await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`)
					.bind(id)
					.first<{ n: number }>()
			)?.n;
		expect(await count("integrations", "service_id", service.id)).toBe(0);
		expect(
			await count("integration_keys", "integration_id", path.split("/").at(-1) as string)
		).toBe(0);
		expect(await count("integrations", "service_id", kept.service.id)).toBe(1);
		expect(
			await count("integration_keys", "integration_id", kept.path.split("/").at(-1) as string)
		).toBe(1);
	});
});

describe("incidents", () => {
	it("shows the incident an alert links to, with its sample", async () => {
		const service = await createService();
		const e = ErrorEventSchema.parse({
			service: service.name,
			method: "GET",
			status: 500,
			route: "/x",
			count: 5,
		});
		await recordEvents(env, [e]);
		const [{ incident }] = await notifications.sent();
		const { status, body } = await api("GET", `/incidents/${incident.id}`);
		expect(status).toBe(200);
		expect(body).toMatchObject({ serviceId: service.id, state: "open", count: 5, sample: e });
		expect((await api("GET", "/incidents/nope")).status).toBe(404);
	});
});

describe("unexpected errors", () => {
	it("answers a plain 500 and tells the operator, without the confirmation token", async () => {
		const broken = (message: string) => ({
			...env,
			DB: {
				prepare: () => {
					throw new Error(message);
				},
			} as unknown as D1Database,
		});
		expect(await api("GET", "/teams", undefined, broken("D1 exploded"))).toEqual({
			status: 500,
			body: { error: "Internal Server Error" },
		});
		expect((await request("/verify/s3cret-token", {}, broken("D1 is gone"))).status).toBe(500);
		const reports = (await emails.sent()).map((e) => e.text);
		expect(reports).toHaveLength(2);
		expect(reports[0]).toContain("GET /admin/teams");
		expect(reports[1]).toContain("GET /verify/:token");
		expect(reports.join()).not.toContain("s3cret-token");
	});
});
