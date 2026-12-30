import {
	createExecutionContext,
	createMessageBatch,
	env,
	getQueueResult,
	runDurableObjectAlarm,
} from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/env";
import type {
	NotificationMessage,
	QueuedEvent,
	QueuedNotification,
	Transition,
} from "../src/incident-types";
import worker from "../src/index";
import { sendOpenAlerts } from "../src/notifier";
import { sendCatchUps } from "../src/notifier/catch-up";
import { emails, forgetProblems, problems, seedMember, seedService, tomorrowAt } from "./helpers";

const START = tomorrowAt(14) + 120;
const OPERATOR = "operator@flarebell.test";
const seconds = () => Math.floor(Date.now() / 1000);
const advance = (minutes: number) => vi.setSystemTime(Date.now() + minutes * 60_000);

const failing = (when: (to: string) => boolean, code = "E_INTERNAL_SERVER_ERROR"): Env => ({
	...env,
	EMAIL: {
		send: (email: { to: string }) =>
			when(email.to)
				? Promise.reject(Object.assign(new Error("no"), { code }))
				: env.EMAIL.send(email as never),
	} as unknown as SendEmail,
});
const down = failing(() => true);

async function alert(service: string, state = "open", title = `Error in ${service}`) {
	const id = `incident-${crypto.randomUUID()}`;
	await env.DB.prepare(
		`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
			first_seen_at, last_seen_at, updated_at)
		VALUES (?1, 'default', ?2, 'production', ?1, ?3, ?4, 7, ?5, ?5, 1)`
	)
		.bind(id, service, title, state, seconds())
		.run();
	return { id, service, title };
}

function message(
	of: { id: string; service: string; title: string },
	transition: Transition = "open",
	hourlyCap = 20
): NotificationMessage {
	return {
		id: crypto.randomUUID(),
		transition,
		at: seconds(),
		hourlyCap,
		incident: {
			id: of.id,
			orgId: "default",
			serviceId: of.service,
			serviceName: of.service,
			environment: "production",
			fingerprint: of.id,
			title: of.title,
			count: 7,
			since: seconds(),
			firstSeenAt: seconds(),
			lastSeenAt: seconds(),
		},
	};
}

async function deliver(body: QueuedNotification, testEnv: Env = env, attempts = 1) {
	const batch = createMessageBatch("notifications", [
		{ id: "m", timestamp: new Date(), attempts, body },
	]);
	const ctx = createExecutionContext();
	await worker.queue(batch, testEnv);
	return (await getQueueResult(batch, ctx)).explicitAcks.length === 1;
}

/** An outage longer than the quick retries. */
async function miss(body: QueuedNotification, testEnv: Env = down) {
	for (let attempt = 1; attempt < 6; attempt++) {
		expect(await deliver(body, testEnv, attempt)).toBe(false);
		advance(1);
	}
	expect(await deliver(body, testEnv, 6)).toBe(true);
}

let nextService = 0;
async function team(...members: string[]): Promise<string> {
	const service = `catch-${nextService++}`;
	await seedService(service);
	for (const email of members) await seedMember(email, { service });
	return service;
}

const to = async (recipient: string) => (await emails.sent()).filter((e) => e.to === recipient);
const rows = async (recipient: string) =>
	(
		await env.DB.prepare("SELECT * FROM notifications WHERE recipient = ? ORDER BY rowid")
			.bind(recipient)
			.all<{ status: string; missed_since: number | null; summary_id: string | null }>()
	).results;

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	vi.setSystemTime(START * 1000);
	await emails.reset();
	await env.DB.batch(
		["notifications", "incidents", "team_members"].map((table) =>
			env.DB.prepare(`DELETE FROM ${table}`)
		)
	);
});
afterEach(() => {
	vi.useRealTimers();
});

describe("an email about how alerts stand", () => {
	it.each([
		[
			"catching up",
			async (of: Awaited<ReturnType<typeof alert>>) => {
				await miss(message(of));
				await sendCatchUps(env);
			},
		],
		[
			"summing up what the hourly limit held back",
			async (of: Awaited<ReturnType<typeof alert>>) => {
				await deliver(message(await alert(of.service), "open", 1));
				await deliver(message(of, "open", 1));
				await deliver({ id: "s1", transition: "summary", orgId: "default", recipient: "a@x.test" });
			},
		],
		[
			"welcoming a new member",
			async () => {
				const member = await env.DB.prepare("SELECT id FROM team_members").first<string>("id");
				await sendOpenAlerts(env, "default", [member as string]);
			},
		],
	])("counts the errors since each alert last opened when %s", async (_, send) => {
		const of = await alert(await team("a@x.test"));
		await env.DB.prepare("UPDATE incidents SET count_since_open = 2 WHERE id = ?")
			.bind(of.id)
			.run();
		await send(of);
		expect((await to("a@x.test")).at(-1)?.text).toContain("2 errors");
	});
});

describe("why someone got an email about how alerts stand", () => {
	async function twoTeams() {
		const alerts = [];
		for (const kind of ["<i>Web</i>", "Shop"]) {
			const service = await team("a@x.test");
			const name = `${kind} ${service}`;
			await env.DB.prepare(
				"UPDATE teams SET name = ? WHERE id = (SELECT team_id FROM services WHERE id = ?)"
			)
				.bind(name, service)
				.run();
			alerts.push({ ...(await alert(service)), team: name });
		}
		return alerts;
	}
	const members = async () =>
		(await env.DB.prepare("SELECT id FROM team_members").all<{ id: string }>()).results.map(
			({ id }) => id
		);

	it.each([
		[
			"catching up",
			async (both: Awaited<ReturnType<typeof twoTeams>>) => {
				for (const of of both) await miss(message(of));
				await sendCatchUps(env);
			},
		],
		[
			"summing up what the hourly limit held back",
			async (both: Awaited<ReturnType<typeof twoTeams>>) => {
				await deliver(message(await alert(both[0].service, "resolved"), "open", 1));
				for (const of of both) await deliver(message(of, "open", 1));
				await deliver({ id: "s1", transition: "summary", orgId: "default", recipient: "a@x.test" });
			},
		],
		["welcoming a new member", async () => sendOpenAlerts(env, "default", await members())],
	])("names each team when %s", async (_, send) => {
		const both = await twoTeams();
		await send(both);
		const [shop, web] = both.map((of) => of.team).sort((a, b) => a.localeCompare(b));
		const email = (await to("a@x.test")).at(-1);
		expect(email?.text.trimEnd().split("\n").at(-1)).toBe(
			`You got this because you're on these teams in Flarebell: ${shop} and ${web}. Change who gets these alerts: https://flarebell.test/admin/team`
		);
		expect(email?.html).toContain("&#60;i&#62;Web&#60;/i&#62; catch-");
		expect(email?.html).not.toContain("<i>");
	});
});

describe("an open alert in an email about how alerts stand", () => {
	async function pair() {
		const service = await team("a@x.test");
		const rows = [
			{ title: "Busy", quietMin: 45, resolveAfterMin: 60 },
			{ title: "Silent", quietMin: 20, resolveAfterMin: 15 },
		];
		const made = [];
		for (const { title, quietMin, resolveAfterMin } of rows) {
			const of = await alert(service, "open", title);
			await env.DB.prepare(
				"UPDATE incidents SET last_seen_at = ?, resolve_after_min = ? WHERE id = ?"
			)
				.bind(seconds() - quietMin * 60, resolveAfterMin, of.id)
				.run();
			made.push(of);
		}
		return made;
	}

	it.each([
		[
			"catching up",
			async (both: Awaited<ReturnType<typeof pair>>) => {
				for (const of of both) await miss(message(of));
				await sendCatchUps(env);
			},
		],
		[
			"summing up what the hourly limit held back",
			async (both: Awaited<ReturnType<typeof pair>>) => {
				await deliver(message(await alert(both[0].service, "resolved"), "open", 1));
				for (const of of both) await deliver(message(of, "open", 1));
				await deliver({ id: "s1", transition: "summary", orgId: "default", recipient: "a@x.test" });
			},
		],
		[
			"welcoming a new member",
			async () => {
				const member = await env.DB.prepare("SELECT id FROM team_members").first<string>("id");
				await sendOpenAlerts(env, "default", [member as string]);
			},
		],
	])("only says it is still failing if it is, when %s", async (_, send) => {
		await send(await pair());
		const text = (await to("a@x.test")).at(-1)?.text;
		expect(text).toMatch(/- Busy\n {2}\S+\. Still failing, /);
		expect(text).toMatch(/- Silent\n {2}\S+\. Still open, /);
	});
});

describe("after an email fault", () => {
	it("sends each person one email listing everything they missed", async () => {
		const service = await team("a@x.test", "b@x.test");
		const first = await alert(service, "resolved", "Ended meanwhile");
		const second = await alert(service, "open", "Still going");
		const open = message(first);
		await miss(open);
		await miss(message(second));
		expect(await deliver(message(first, "resolved"))).toBe(true);
		expect(await emails.sent()).toEqual([]);

		await sendCatchUps(env);
		await sendCatchUps(env);
		for (const person of ["a@x.test", "b@x.test"]) {
			const [email, ...more] = await to(person);
			expect(more).toEqual([]);
			expect(email.subject).toBe("2 alerts you missed while we couldn't email you");
			expect(email.text).toMatch(/We couldn't email you between 14:02 UTC on .* and /);
			expect(email.text).toContain("Ended meanwhile");
			expect(email.text).toContain("Resolved");
			expect(email.text).toContain("Still going");
		}
		expect(await deliver(open, env, 7)).toBe(true);
		expect(await to("a@x.test")).toHaveLength(1);
	});

	it("keeps a resolved email back while the first is still being retried", async () => {
		const of = await alert(await team("a@x.test"));
		const open = message(of);
		expect(await deliver(open, down)).toBe(false);
		await deliver(message(of, "resolved"));
		expect(await emails.sent()).toEqual([]);
		await sendCatchUps(env);
		expect(await deliver(open, env, 2)).toBe(true);
		expect(await to("a@x.test")).toHaveLength(1);
	});

	it("uses the index for the 5-minute query", async () => {
		const { results } = await env.DB.prepare(
			`EXPLAIN QUERY PLAN SELECT org_id, recipient FROM notifications
			WHERE missed_since IS NOT NULL AND summary_id IS NULL GROUP BY org_id, recipient`
		).all<{ detail: string }>();
		expect(results.map((r) => r.detail).join()).toContain("idx_notifications_missed");
	});

	it("holds back one person without stopping another's quick retry", async () => {
		const of = await alert(await team("a@x.test", "b@x.test"));
		await deliver(
			message(of),
			failing((recipient) => recipient === "b@x.test")
		);
		await emails.reset();
		const reminder = message(of, "still_firing");
		expect(
			await deliver(
				reminder,
				failing((recipient) => recipient === "a@x.test")
			)
		).toBe(false);
		expect(await deliver(reminder, env, 2)).toBe(true);
		expect(await to("a@x.test")).toHaveLength(1);
		expect(await to("b@x.test")).toEqual([]);
	});

	it("sends an email held during a catch-up in the next one", async () => {
		const service = await team("a@x.test");
		const of = await alert(service);
		await miss(message(of));
		const during: Env = {
			...env,
			EMAIL: {
				send: async (email: never) => {
					await deliver(message(of, "resolved"));
					await env.EMAIL.send(email);
				},
			} as unknown as SendEmail,
		};
		await sendCatchUps(during);
		expect(await to("a@x.test")).toHaveLength(1);
		await sendCatchUps(env);
		expect(await to("a@x.test")).toHaveLength(2);
	});

	it("sends nothing to someone removed from the team meanwhile", async () => {
		const of = await alert(await team("gone@x.test"));
		await miss(message(of));
		await env.DB.prepare("DELETE FROM team_members").run();
		await sendCatchUps(env);
		expect(await to("gone@x.test")).toEqual([]);
		expect(await rows("gone@x.test")).toMatchObject([{ missed_since: null, summary_id: null }]);
	});

	it("puts a missed hourly summary and a missed alert in one email", async () => {
		const service = await team("a@x.test");
		await miss(message(await alert(service, "open", "Missed outright")));
		await deliver(message(await alert(service), "open", 1));
		const capped = await alert(service, "open", "Over the limit");
		await deliver(message(capped, "open", 1));
		await miss({ id: "summary-1", transition: "summary", orgId: "default", recipient: "a@x.test" });
		await emails.reset();

		await sendCatchUps(env);
		const [email, ...more] = await to("a@x.test");
		expect(more).toEqual([]);
		expect(email.text).toContain("Over the limit");
		expect(email.text).toContain("Missed outright");
		await deliver({ id: "s2", transition: "summary", orgId: "default", recipient: "a@x.test" });
		expect(await to("a@x.test")).toHaveLength(1);
	});

	it("lists at most 50 alerts and says how many more", async () => {
		const service = await team("a@x.test");
		await miss(message(await alert(service)));
		for (let i = 0; i < 51; i++) {
			const of = await alert(service);
			await deliver(message(of), down);
		}
		await sendCatchUps(env);
		const [email] = await to("a@x.test");
		expect(email.subject).toContain("52 alerts");
		expect(email.text).toContain("And 2 more.");
		expect(email.text.match(/\/admin\/alerts\/incident-/g)).toHaveLength(50);
	});

	it("isn't held back by failures left over from before the upgrade", async () => {
		const of = await alert(await team("a@x.test"));
		await env.DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition,
				status, sent_at)
			VALUES ('old', 'default', ?, 'old', 'a@x.test', 'open', 'failed', ?)`
		)
			.bind(of.id, START - 3600)
			.run();
		await deliver(message(of, "resolved"));
		expect(await to("a@x.test")).toHaveLength(1);
	});
});

describe("an address that keeps failing", () => {
	const bad = failing((recipient) => recipient === "bad@x.test", "E_RECIPIENT_NOT_ALLOWED");

	it("is tried hourly, given up after a day, and then holds nothing back", async () => {
		const of = await alert(await team("bad@x.test"));
		await miss(message(of), bad);
		const attempts = vi.fn(() => true);
		const counting = failing(attempts, "E_RECIPIENT_NOT_ALLOWED");
		await sendCatchUps(counting);
		expect(attempts).not.toHaveBeenCalled();
		advance(61);
		await sendCatchUps(counting);
		await sendCatchUps(counting);
		expect(attempts).toHaveBeenCalledTimes(1);

		advance(24 * 60);
		await sendCatchUps(counting);
		expect(attempts).toHaveBeenCalledTimes(1);
		expect(await rows("bad@x.test")).toMatchObject([{ status: "failed", missed_since: null }]);
		await deliver(message(of, "resolved"));
		expect(await to("bad@x.test")).toHaveLength(1);
	});

	it("doesn't delay anyone else's catch-up", async () => {
		const of = await alert(await team("bad@x.test", "good@x.test"));
		await miss(message(of));
		await sendCatchUps(bad);
		expect(await to("good@x.test")).toHaveLength(1);
	});

	it("is given up after 7 days whatever the error", async () => {
		const of = await alert(await team("a@x.test"));
		await miss(message(of));
		advance(7 * 24 * 60);
		await sendCatchUps(env);
		expect(await emails.sent()).toEqual([]);
		expect(await rows("a@x.test")).toMatchObject([{ missed_since: null }]);
	});
});

describe("the operator", () => {
	beforeEach(async () => {
		await forgetProblems();
		// Past what the tests above reported.
		advance(24 * 60);
	});

	it("hears of an outage once email works again", async () => {
		await miss(message(await alert(await team("a@x.test"))));
		expect(await to(OPERATOR)).toEqual([]);
		advance(30);
		await runDurableObjectAlarm(problems);
		expect((await to(OPERATOR)).map((e) => e.subject)).toEqual(["Flarebell can send email again"]);
	});

	it("hears at once of an address that can't receive email", async () => {
		const bad = failing(() => true, "E_RECIPIENT_NOT_ALLOWED");
		await miss(message(await alert(await team("a@x.test"))), bad);
		const [email] = await to(OPERATOR);
		expect(email.subject).toBe("Flarebell hit an error in notifier: Error");
		expect(email.text).toContain("1 of 1 emails failed: E_RECIPIENT_NOT_ALLOWED");
	});
});

describe("while the database is down", () => {
	const broken: Env = {
		...env,
		DB: {
			prepare: () => {
				throw new Error("D1 is down");
			},
		} as unknown as D1Database,
	};

	it("retries a notification, less and less often, and tells the operator once", async () => {
		const of = await alert(await team("a@x.test"));
		const body = message(of);
		for (const attempt of [1, 2, 6, 20]) {
			expect(await deliver(body, broken, attempt)).toBe(false);
		}
		expect(await to(OPERATOR)).toHaveLength(1);
		expect(await deliver(body, env, 21)).toBe(true);
		expect(await to("a@x.test")).toHaveLength(1);
	});

	it.each([
		[1, 30],
		[5, 480],
		[30, 3600],
	])("puts error events back after attempt %i for %i seconds", async (attempts, delaySeconds) => {
		const event: QueuedEvent = {
			v: 1,
			service: "not-cached",
			environment: "production",
			method: "GET",
			path: "/",
			status: 500,
			count: 1,
			timestamp: seconds(),
		} as QueuedEvent;
		const batch = createMessageBatch("error-events", [
			{ id: "e", timestamp: new Date(), attempts, body: event },
		]);
		const retry = vi.spyOn(batch.messages[0], "retry");
		await worker.queue(batch, broken);
		expect(retry).toHaveBeenCalledWith({ delaySeconds });
	});
});
