import { createExecutionContext, env, waitOnExecutionContext } from "cloudflare:test";
import { exportJWK, generateKeyPair, SignJWT } from "jose";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import worker from "../src/index";
import { emails, seedMember, seedService } from "./helpers";

const ORIGIN = "https://flarebell.test";
const ISSUER = "https://team.cloudflareaccess.com";
const TEAM = "/admin/team/team-shop";
const NOBODY = "Nobody gets alerts";
let token: string;

async function call(
	method: "GET" | "HEAD" | "POST",
	path: string,
	{
		form = {} as Record<string, string>,
		bindings = env as Env,
		headers = {} as Record<string, string>,
	} = {}
) {
	const ctx = createExecutionContext();
	const res = await worker.fetch(
		new Request(`${ORIGIN}${path}`, {
			method,
			redirect: "manual",
			headers: { "Cf-Access-Jwt-Assertion": token, Origin: ORIGIN, ...headers },
			body: method === "POST" ? new URLSearchParams(form) : undefined,
		}),
		bindings,
		ctx
	);
	await waitOnExecutionContext(ctx);
	return { status: res.status, location: res.headers.get("Location"), text: await res.text() };
}
const get = (path: string) => call("GET", path);
const post = (path: string, form: Record<string, string> = {}, bindings?: Env) =>
	call("POST", path, { form, bindings });

/** Posts a form, and returns the page it leads to. */
async function follow(path: string, form: Record<string, string> = {}, bindings?: Env) {
	const { status, location } = await post(path, form, bindings);
	expect(status).toBe(303);
	return (await get(location as string)).text;
}

const memberId = async (email: string) =>
	(await env.DB.prepare("SELECT id FROM team_members WHERE email = ?")
		.bind(email)
		.first<string>("id")) as string;
const members = async () =>
	(
		await env.DB.prepare("SELECT email FROM team_members ORDER BY email").all<{ email: string }>()
	).results.map((row) => row.email);
const audits = async () =>
	(
		await env.DB.prepare("SELECT actor, action FROM audit_log ORDER BY rowid").all<{
			actor: string;
			action: string;
		}>()
	).results;
const addApp = (name: string) =>
	env.DB.prepare(
		"INSERT INTO services (id, org_id, team_id, name, created_at, updated_at) VALUES (?1, 'default', 'team-shop', ?1, 1, 1)"
	)
		.bind(name)
		.run();
const addHook = () =>
	env.DB.prepare(
		`INSERT INTO webhooks (id, org_id, team_id, name, url, secret, created_at)
		VALUES ('h', 'default', 'team-shop', 'Pager', 'https://hooks.test/', 's', 1)`
	).run();

beforeAll(async () => {
	const keys = await generateKeyPair("RS256");
	const jwk = { ...(await exportJWK(keys.publicKey)), kid: "k1", alg: "RS256" };
	vi.stubGlobal("fetch", async () => Response.json({ keys: [jwk] }));
	token = await new SignJWT({ email: "admin@example.test" })
		.setProtectedHeader({ alg: "RS256", kid: "k1" })
		.setIssuer(ISSUER)
		.setAudience(env.ACCESS_AUD as string)
		.setExpirationTime("1h")
		.sign(keys.privateKey);
	return () => vi.unstubAllGlobals();
});

beforeEach(async () => {
	await env.DB.batch(
		["webhooks", "team_members", "services", "teams", "audit_log"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`)
		)
	);
	await emails.reset();
	await seedService("shop");
});

afterEach(() => {
	vi.useRealTimers();
	vi.restoreAllMocks();
});

describe("the list of teams", () => {
	const row = async (name: string): Promise<string | undefined> =>
		(await get("/admin/team")).text.split("<li>").find((part) => part.includes(`>${name}</span>`));

	it("shows how many people get each team's alerts, and its apps", async () => {
		await seedService("quiet");
		await seedMember("a@x.test", { service: "shop" });
		await seedMember("b@x.test", { service: "shop" });
		await seedMember("waiting@x.test", { service: "shop", verified: false });
		await addApp("basket");
		expect(await row("team-shop")).toContain("2 people get alerts");
		expect(await row("team-shop")).toContain("Apps: basket and shop");
		expect(await row("team-shop")).not.toContain(NOBODY);
		expect(await row("team-quiet")).toContain(NOBODY);
		for (let i = 1; i <= 5; i++) await addApp(`app-${i}`);
		expect(await row("team-shop")).toContain("Apps: app-1, app-2, app-3, app-4, app-5 and 2 more");
	});

	it("doesn't say nobody gets alerts when a webhook does", async () => {
		await addHook();
		expect(await row("team-shop")).toContain("Alerts go to a webhook only");
	});

	it("leaves out other organisations' teams", async () => {
		await seedService("theirs", "other");
		expect((await get("/admin/team")).text).not.toContain("theirs");
		for (const path of ["", "/delete", "/members/x/remove"]) {
			expect((await get(`/admin/team/team-theirs${path}`)).status).toBe(404);
		}
		for (const path of [
			"/members",
			"/rename",
			"/delete",
			"/members/x/remove",
			"/members/x/resend",
		]) {
			const form = { email: "a@x.test", name: "Mine" };
			expect((await post(`/admin/team/team-theirs${path}`, form)).status).toBe(404);
		}
	});

	it("leaves the admin API's address answering JSON", async () => {
		expect(JSON.parse((await get("/admin/teams")).text).teams).toHaveLength(1);
	});

	it("reads the database as often for many teams as for one", async () => {
		const reads = async () => {
			const batch = vi.spyOn(env.DB, "batch");
			const prepare = vi.spyOn(env.DB, "prepare");
			await get("/admin/team");
			const n = [batch.mock.calls.length, prepare.mock.calls.length];
			vi.restoreAllMocks();
			return n;
		};
		const one = await reads();
		for (let i = 0; i < 30; i++) await seedService(`many-${i}`);
		expect(await reads()).toEqual(one);
	});
});

describe("a team's page", () => {
	it("starts with who gets alerts for which apps", async () => {
		await seedMember("sam@x.test", { service: "shop" });
		await addApp("basket");
		expect((await get(TEAM)).text).toContain("sam@x.test gets alerts for basket and shop.");
		await seedMember("ana@x.test", { service: "shop" });
		expect((await get(TEAM)).text).toContain("ana@x.test and sam@x.test get alerts for");
	});

	it("lists at most 500 people, and those who get alerts first", async () => {
		await env.DB.prepare(
			`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 600)
			INSERT INTO team_members (id, org_id, team_id, email, created_at)
			SELECT 'm' || i, 'default', 'team-shop', 'a' || i || '@x.test', 1 FROM n`
		).run();
		await seedMember("zoe@x.test", { service: "shop" });
		const { text } = await get(TEAM);
		expect(text).toContain("zoe@x.test gets alerts for shop.");
		expect(text).toContain("Only the first 500 people are shown.");
		expect(text.split("Send a new link<")).toHaveLength(500);
	});

	it("shortens a long list of names", async () => {
		for (let i = 1; i <= 8; i++) await seedMember(`p${i}@x.test`, { service: "shop" });
		expect((await get(TEAM)).text).toContain("p5@x.test and 3 more get alerts for shop.");
	});

	it("says when nobody gets alerts, and when only a webhook does", async () => {
		await seedMember("waiting@x.test", { service: "shop", verified: false });
		expect((await get(TEAM)).text).toContain("<strong>Nobody gets alerts</strong> for shop.");
		await addHook();
		const { text } = await get(TEAM);
		expect(text).not.toContain(NOBODY);
		expect(text).toContain("Nobody gets emails about shop.");
	});

	it("tells a waiting link from an expired one, here and on the app's page", async () => {
		await seedMember("w@x.test", { service: "shop", verified: false });
		const until = (seconds: number) =>
			env.DB.prepare("UPDATE team_members SET verify_expires_at = ?")
				.bind(Math.floor(Date.now() / 1000) + seconds)
				.run();
		for (const path of [TEAM, "/admin/apps/shop"]) {
			await until(60);
			expect((await get(path)).text).toContain("Waiting for them to confirm");
			await until(-1);
			const { text } = await get(path);
			expect(text).toContain("Their link has expired");
			expect(text).not.toContain("Waiting for them to confirm");
			expect(text).toContain("Send a new link<");
		}
		const text = await follow(`${TEAM}/members/${await memberId("w@x.test")}/resend`);
		expect(text).toContain("We sent w@x.test a new link.");
		expect(text).toContain("Waiting for them to confirm");
	});

	it("escapes names", async () => {
		await env.DB.prepare("UPDATE teams SET name = '<img src=x>'").run();
		await env.DB.prepare("UPDATE services SET name = '<b>app</b>'").run();
		for (const path of ["/admin/team", TEAM]) {
			const { text } = await get(path);
			expect(text).not.toMatch(/<img src=x>|<b>app/);
			expect(text).toContain("&lt;img src=x&gt;");
		}
	});

	it("is linked from the app's page", async () => {
		expect((await get("/admin/apps/shop")).text).toContain(`href="${TEAM}"`);
	});
});

describe("adding someone", () => {
	it("adds them, emails a link and says so with focus", async () => {
		const text = await follow(`${TEAM}/members`, { email: " New@X.test " });
		expect(await members()).toEqual(["new@x.test"]);
		expect(text).toMatch(
			/role="status" tabindex="-1" autofocus><p>new@x\.test was added\. We sent them a link/
		);
		expect((await emails.sent()).map((email) => email.to)).toEqual(["new@x.test"]);
		expect(await audits()).toEqual([{ actor: "admin@example.test", action: "member.add" }]);
	});

	it.each([
		["not-an-address", 422, "Enter an email address, such as name@example.com"],
		["", 422, "Enter an email address, such as name@example.com"],
		["HERE@x.test", 409, "This address is already on the team"],
	])("refuses %j beside the field and keeps it", async (email, status, message) => {
		await seedMember("here@x.test", { service: "shop" });
		const { status: got, text } = await post(`${TEAM}/members`, { email });
		expect(got).toBe(status);
		expect(text).toContain(`id="email-error"><strong>Error:</strong> ${message}`);
		expect(text).toContain(`name="email" value="${email}"`);
		expect(text).toContain('<a href="#email">');
		expect(await members()).toEqual(["here@x.test"]);
	});

	it("adds an address once when the form is sent twice at once", async () => {
		const answers = await Promise.all(
			[1, 2].map(() => post(`${TEAM}/members`, { email: "a@x.test" }))
		);
		expect(answers.map((answer) => answer.status).sort()).toEqual([303, 409]);
		expect(await members()).toEqual(["a@x.test"]);
		expect(await emails.sent()).toHaveLength(1);
	});

	it.each([
		["E_RECIPIENT_PLAN_RESTRICTED", "On the Workers Free plan"],
		["E_OTHER", "Check your email settings"],
	])("says what to do when the email fails with %s", async (code, advice) => {
		vi.spyOn(console, "error").mockImplementation(() => {});
		const send = () => Promise.reject(Object.assign(new Error("secret"), { code }));
		const failing = { ...env, EMAIL: { send } } as unknown as Env;
		const added = await follow(`${TEAM}/members`, { email: "a@x.test" }, failing);
		expect(added).toContain("a@x.test was added, but the confirmation email could not be sent.");
		expect(added).toContain(advice);
		const path = `${TEAM}/members/${await memberId("a@x.test")}/resend`;
		expect(await follow(path, {}, failing)).toContain("A link was sent less than a minute ago");
		vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 61_000 });
		const resent = await follow(path, {}, failing);
		expect(resent).toContain("The new link for a@x.test could not be sent.");
		expect(resent).toContain(advice);
	});

	it("says when their alerts start now, and why", async () => {
		await seedService("known");
		await seedMember("a@x.test", { service: "known" });
		const text = await follow(`${TEAM}/members`, { email: "a@x.test" });
		expect(text).toContain(
			"a@x.test was added. Their alerts start now, because they&#39;ve already"
		);
		expect(text).toContain("We emailed them to say so.");
		expect(text).toContain("a@x.test gets alerts for shop.");
		vi.spyOn(console, "error").mockImplementation(() => {});
		const send = () => Promise.reject(new Error("secret"));
		await seedService("third");
		const { location } = await post("/admin/team/team-third/members", { email: "a@x.test" }, {
			...env,
			EMAIL: { send },
		} as unknown as Env);
		expect((await get(location as string)).text).toContain("so let them know");
	});

	it("sends no link to someone who has confirmed", async () => {
		await seedMember("a@x.test", { service: "shop" });
		const text = await follow(`${TEAM}/members/${await memberId("a@x.test")}/resend`);
		expect(text).toContain("a@x.test has already confirmed.");
		expect(await emails.sent()).toEqual([]);
	});
});

describe("removing someone", () => {
	it("asks first and names the apps, then removes them", async () => {
		await seedMember("a@x.test", { service: "shop" });
		await seedMember("b@x.test", { service: "shop" });
		const path = `${TEAM}/members/${await memberId("a@x.test")}/remove`;
		const { text } = await get(path);
		expect(text).toContain("Remove a@x.test?");
		expect(text).toContain("They stop getting alerts for shop.");
		expect(text).not.toContain("last person");
		expect(await members()).toHaveLength(2);

		expect(await follow(path)).toContain("autofocus><p>They were removed");
		expect(await members()).toEqual(["b@x.test"]);
		expect(await audits()).toEqual([{ actor: "admin@example.test", action: "member.remove" }]);
	});

	it("warns about the last person who gets alerts, and still allows it", async () => {
		await seedMember("a@x.test", { service: "shop" });
		await seedMember("waiting@x.test", { service: "shop", verified: false });
		const path = `${TEAM}/members/${await memberId("a@x.test")}/remove`;
		expect((await get(path)).text).toContain("They are the last person who gets alerts for shop.");
		expect((await get(path)).text).toContain("nobody is told when they fail");
		await addHook();
		expect((await get(path)).text).toContain("Alerts still go to this team&#39;s webhooks.");
		await follow(path);
		expect(await members()).toEqual(["waiting@x.test"]);
	});

	it("says so when they have gone already", async () => {
		for (const { location } of [
			await get(`${TEAM}/members/gone/remove`),
			await post(`${TEAM}/members/gone/remove`),
			await post(`${TEAM}/members/gone/resend`),
		]) {
			expect(location).toBe(`${TEAM}?notice=gone`);
		}
		expect((await get(`${TEAM}?notice=gone`)).text).toContain("isn&#39;t on this team any more");
	});

	it("leads to the team's page both times when pressed twice at once", async () => {
		await seedMember("a@x.test", { service: "shop" });
		const path = `${TEAM}/members/${await memberId("a@x.test")}/remove`;
		const answers = await Promise.all([1, 2, 3, 4].map(() => post(path)));
		expect(answers.map((answer) => answer.status)).toEqual([303, 303, 303, 303]);
		expect(answers.filter(({ location }) => location?.endsWith("=removed"))).toHaveLength(1);
		expect(await audits()).toHaveLength(1);
	});

	it("can't reach someone on another team", async () => {
		await seedService("other-app");
		await seedMember("a@x.test", { service: "other-app" });
		const { location } = await post(`${TEAM}/members/${await memberId("a@x.test")}/remove`);
		expect(location).toBe(`${TEAM}?notice=gone`);
		expect(await members()).toEqual(["a@x.test"]);
	});
});

describe("renaming and deleting", () => {
	it("renames the team", async () => {
		const text = await follow(`${TEAM}/rename`, { name: " Shop " });
		expect(text).toContain("Team renamed.");
		expect(text).toContain("<h1>Shop</h1>");
		expect(await audits()).toEqual([{ actor: "admin@example.test", action: "team.update" }]);
	});

	it.each([
		["", 422, "Enter a name for the team"],
		["x".repeat(101), 422, "Use 100 characters or fewer for the team name"],
		["team-taken", 409, "A team with this name already exists"],
	])("refuses the name %j", async (name, status, message) => {
		await seedService("taken");
		const { status: got, text } = await post(`${TEAM}/rename`, { name });
		expect(got).toBe(status);
		expect(text).toContain(`id="name-error"><strong>Error:</strong> ${message}`);
		expect(text).toContain(`name="name" value="${name}"`);
	});

	it("deletes only a team with no apps, after asking", async () => {
		expect((await get(TEAM)).text).not.toContain("Delete this team");
		for (const { location } of [await get(`${TEAM}/delete`), await post(`${TEAM}/delete`)]) {
			expect(location).toBe(`${TEAM}?notice=apps`);
		}
		await env.DB.prepare("DELETE FROM services").run();
		await seedMember("a@x.test", { service: "shop" });
		expect((await get(TEAM)).text).toContain("Delete this team");
		expect((await get(`${TEAM}/delete`)).text).toContain("Delete team-shop?");
		expect(await follow(`${TEAM}/delete`)).toContain("Team deleted.");
		expect(await members()).toEqual([]);
		expect(await audits()).toEqual([{ actor: "admin@example.test", action: "team.delete" }]);
	});
});

describe("a form's address and other sites", () => {
	it("changes nothing for a HEAD request, which Hono sends to the GET handler", async () => {
		await seedMember("a@x.test", { service: "shop" });
		const remove = `${TEAM}/members/${await memberId("a@x.test")}/remove`;
		expect((await call("HEAD", remove)).status).toBe(200);
		await env.DB.prepare("DELETE FROM services").run();
		expect((await call("HEAD", `${TEAM}/delete`)).status).toBe(200);
		expect(await members()).toEqual(["a@x.test"]);
		expect(await audits()).toEqual([]);
	});

	it.each(["members", "rename", "members/x/resend"])(
		"leads from /%s to the team's page",
		async (path) => {
			const { status, location } = await get(`${TEAM}/${path}`);
			expect([status, location]).toEqual([303, `${TEAM}?notice=signin`]);
			expect((await get(location as string)).text).toContain("Nothing was changed.");
		}
	);

	it("refuses a form from another site", async () => {
		const headers = { Origin: "https://evil.test" };
		const form = { email: "evil@x.test" };
		expect((await call("POST", `${TEAM}/members`, { form, headers })).status).toBe(403);
		expect(await members()).toEqual([]);
	});

	it("ignores a notice it doesn't know", async () => {
		expect((await get(`${TEAM}?notice=constructor&added=x&email=y`)).text).not.toContain(
			"autofocus"
		);
	});
});
