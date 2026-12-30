import { createExecutionContext, createMessageBatch, env, getQueueResult } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NotificationRow } from "../src/db/schema";
import type { Env } from "../src/env";
import type { NotificationMessage, QueuedNotification, Transition } from "../src/incident-types";
import worker from "../src/index";
import {
	renderAlert,
	renderConfirmation,
	renderSelfError,
	renderTest,
	stackFrames,
} from "../src/notifier/render";
import { reportSelf } from "../src/notifier/self";
import { emails, seedMember, seedService } from "./helpers";

const OPERATOR = "operator@flarebell.test";
const START = Date.UTC(2026, 11, 18, 14, 2) / 1000;

let nextService = 0;

function message(
	service: string,
	overrides: Partial<NotificationMessage["incident"]> = {},
	{ transition = "open", hourlyCap = 20 }: { transition?: Transition; hourlyCap?: number } = {}
): NotificationMessage {
	const frames = Array.from({ length: 8 }, (_, i) => `    at frame${i} (src/a.ts:${i}:1)`);
	return {
		id: crypto.randomUUID(),
		transition,
		at: START + 180,
		hourlyCap,
		incident: {
			id: `incident-${service}`,
			orgId: "default",
			serviceId: service,
			serviceName: service,
			environment: "production",
			fingerprint: "fp",
			title: "TypeError in GET /projects/:id",
			count: 312,
			since: START,
			firstSeenAt: START,
			lastSeenAt: START + 170,
			firstSeenVersion: { id: "a1b2c3", tag: "v0.14.0" },
			error: {
				name: "TypeError",
				message: "Cannot read properties of undefined",
				stack: ["TypeError: Cannot read properties of undefined", ...frames].join("\n"),
			},
			...overrides,
		},
	};
}

async function setup(...members: string[]): Promise<string> {
	const service = `service-${nextService++}`;
	await seedService(service);
	for (const email of members) await seedMember(email, { service });
	await env.DB.prepare(
		`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state,
			first_seen_at, last_seen_at, updated_at)
		VALUES (?, 'default', ?, 'production', 'fp', 'TypeError in GET /projects/:id', 'open', 1, 1, 1)`
	)
		.bind(`incident-${service}`, service)
		.run();
	return service;
}

async function deliver(
	bodies: QueuedNotification[],
	{ testEnv = env, attempts = 1 }: { testEnv?: Env; attempts?: number } = {}
) {
	const batch = createMessageBatch(
		"notifications",
		bodies.map((body, i) => ({ id: `m${i}`, timestamp: new Date(), attempts, body }))
	);
	const retries = batch.messages.map((m) => vi.spyOn(m, "retry"));
	const ctx = createExecutionContext();
	await worker.queue(batch, testEnv);
	const { explicitAcks, retryMessages } = await getQueueResult(batch, ctx);
	const delays = retries.flatMap((retry) => retry.mock.calls.map(([o]) => o?.delaySeconds));
	return { acked: explicitAcks, retried: retryMessages.map((m) => m.msgId), delays };
}

const sentTo = async (email: string) => (await emails.sent()).filter((e) => e.to === email);

const logFor = async (recipient: string) =>
	(
		await env.DB.prepare("SELECT * FROM notifications WHERE recipient = ? ORDER BY rowid")
			.bind(recipient)
			.all<NotificationRow>()
	).results;

function emailFailingFor(recipient: string): Env {
	const EMAIL = {
		send: (email: { to: string }) =>
			email.to === recipient
				? Promise.reject(
						Object.assign(new Error("recipient not allowed"), { code: "E_RECIPIENT_NOT_ALLOWED" })
					)
				: env.EMAIL.send(email as never),
	} as unknown as SendEmail;
	return { ...env, EMAIL };
}

beforeEach(async () => {
	vi.useFakeTimers({ toFake: ["Date"] });
	await emails.reset();
});
afterEach(() => {
	vi.useRealTimers();
});

describe("recipients", () => {
	it("emails every verified member of the service's team, and nobody else", async () => {
		await setup("other-team@x.test");
		const service = await setup("a1@x.test", "b1@x.test");
		await seedMember("unverified@x.test", { service, verified: false });
		const { acked } = await deliver([message(service)]);

		expect(acked).toEqual(["m0"]);
		expect((await emails.sent()).map((e) => e.to)).toEqual(["a1@x.test", "b1@x.test"]);
		expect((await emails.sent())[0].from).toEqual({
			name: "Flarebell",
			email: "alerts@flarebell.test",
		});
		expect(await logFor("a1@x.test")).toMatchObject([
			{ status: "sent", transition: "open", incident_id: `incident-${service}`, error: null },
		]);
	});

	it("links emails about one alert into one conversation, apart from other alerts", async () => {
		const service = await setup("threads@x.test");
		const other = await setup("threads@x.test");
		await deliver([message(service)]);
		vi.setSystemTime(Date.now() + 2 * 3600 * 1000);
		await deliver([message(service, {}, { transition: "resolved" }), message(other)]);

		const headers = (await sentTo("threads@x.test")).map((e) => e.headers);
		const parents = headers.map((h) => h["In-Reply-To"]);
		const id = `<incident-${service}@flarebell.test>`;
		expect(parents).toEqual([id, id, `<incident-${other}@flarebell.test>`]);
		expect(headers.map((h) => h.References)).toEqual(parents);

		const indexes = headers.map((h) =>
			Uint8Array.from(atob(h["Thread-Index"]), (c) => c.charCodeAt(0))
		);
		expect(indexes.map((i) => [i.length, i[0]])).toEqual(Array(3).fill([22, 1]));
		const [open, resolved, another] = indexes.map((i) => i.slice(6).join());
		expect(resolved).toBe(open);
		expect(another).not.toBe(open);
	});

	it("uses the configured sender address", async () => {
		const service = await setup("from@x.test");
		await deliver([message(service)], { testEnv: { ...env, EMAIL_FROM: "ops@x.test" } });
		expect((await emails.sent())[0].from.email).toBe("ops@x.test");
	});

	it.each([
		["is unconfirmed", ["waiting@x.test"], /Nobody on .+ has confirmed their address yet/],
		["is on the team", [], /Nobody is on .+ yet/],
	])("tells the operator which alert reached nobody when nobody %s", async (_, members, why) => {
		const service = await setup();
		for (const email of members) await seedMember(email, { service, verified: false });
		const app = `lonely-${members.length}`;
		const { acked } = await deliver([message(service, { serviceName: app })]);
		expect(acked).toEqual(["m0"]);
		const [email] = await sentTo(OPERATOR);
		expect(email.subject).toBe(`Nobody was emailed about an alert in ${app}`);
		expect(email.text).toContain("started failing at ");
		expect(email.text).toMatch(why);
		expect(email.text).toContain(`/admin/apps/${service}`);
		expect(email.html).toContain("See who gets alerts");
		expect(email.text).not.toContain("Flarebell itself failed");
		expect(email.text).not.toMatch(/\n\s+at /);
	});

	it("sends the operator nothing when such an alert resolves", async () => {
		const service = await setup();
		const { acked } = await deliver([message(service, {}, { transition: "resolved" })]);
		expect(acked).toEqual(["m0"]);
		expect(await sentTo(OPERATOR)).toEqual([]);
	});

	it("gives when this alert started, not when the error was first seen", async () => {
		const service = await setup();
		await deliver([
			message(service, { firstSeenAt: START - 90 * 86400 }, { transition: "regressed" }),
		]);
		const [email] = await sentTo(OPERATOR);
		expect(email.text).toContain("started failing at 14:02 UTC on 18 Dec 2026.");
	});
});

describe("reminder emails", () => {
	it.each([
		[{ nextInMin: 60 }, "Nobody has acknowledged this yet.", "1 hour."],
		[
			{ nextInMin: 90, acked: { by: "sam@example.com", at: START + 60 } },
			"sam@example.com acknowledged this at 14:03 UTC on 18 Dec 2026.",
			"1 hour 30 minutes.",
		],
		[{ nextInMin: 1440, acked: {} }, "Someone acknowledged this.", "24 hours."],
		[{ nextInMin: 60, acked: { by: "key:agent" } }, "agent (key) acknowledged this.", "1 hour."],
	])("say who has acknowledged and when the next one is", async (reminder, who, next) => {
		const service = await setup("r@x.test");
		await deliver([{ ...message(service, {}, { transition: "still_firing" }), reminder }]);
		const [email] = await emails.sent();
		expect(email.text).toContain(`${who} If errors keep arriving, the next reminder is in ${next}`);
	});
});

describe("the reminder for a quiet alert", () => {
	it.each([
		[{ nextInMin: 1440 }, "Nobody has acknowledged this yet."],
		[
			{ nextInMin: 1440, acked: { by: "sam@example.com", at: START + 60 } },
			"sam@example.com acknowledged this at 14:03 UTC on 18 Dec 2026.",
		],
	])(
		"says nothing new has arrived, when the last error was and who has it",
		async (reminder, who) => {
			const service = await setup("still@x.test");
			await deliver([{ ...message(service, {}, { transition: "still_open" }), reminder }]);
			const [email] = await emails.sent();
			expect(email.text).toContain(`Still open in ${service}`);
			expect(email.text).toContain(
				"No new errors in the last 24 hours. 312 errors since 14:02 UTC on 18 Dec 2026, the last one at 14:04 UTC on 18 Dec 2026."
			);
			expect(email.text).toContain(`${who} If it stays quiet, the next reminder is in 24 hours.`);
			expect(email.text).not.toContain("Still failing");
			expect(email.html).toContain('bgcolor="#f4d320"');
		}
	);
});

describe("the last reminder for a quiet alert", () => {
	it("says when the alert resolves itself, not when the next reminder is", async () => {
		const service = await setup("last@x.test");
		const reminder = { nextInMin: 1440, resolvesAt: START + 120 };
		await deliver([{ ...message(service, {}, { transition: "still_open" }), reminder }]);
		const [email] = await emails.sent();
		expect(email.text).toContain(
			"Nobody has acknowledged this yet. If it stays quiet, it resolves itself at 14:04 UTC on 18 Dec 2026."
		);
		expect(email.text).not.toContain("next reminder");
	});
});

describe("failures", () => {
	it("retries with backoff, and never emails the same person twice", async () => {
		const service = await setup("bad@x.test", "good@x.test");
		const body = message(service);
		const first = await deliver([body], { testEnv: emailFailingFor("bad@x.test") });
		expect(first.acked).toEqual([]);
		expect(first).toMatchObject({ retried: ["m0"], delays: [30] });
		expect(await logFor("bad@x.test")).toMatchObject([
			{ status: "failed", error: "E_RECIPIENT_NOT_ALLOWED: recipient not allowed" },
		]);

		const second = await deliver([body], {
			testEnv: emailFailingFor("bad@x.test"),
			attempts: 4,
		});
		expect(second).toMatchObject({ retried: ["m0"], delays: [240] });

		expect((await deliver([body], { attempts: 5 })).acked).toEqual(["m0"]);
		expect(await sentTo("good@x.test")).toHaveLength(1);
		expect(await sentTo("bad@x.test")).toHaveLength(1);
		expect(await logFor("bad@x.test")).toMatchObject([{ status: "sent", error: null }]);
	});

	it("doesn't let one bad message hold up the rest of the batch", async () => {
		const bad = await setup("blocked@x.test");
		const good = await setup("fine@x.test");
		const { acked, retried } = await deliver([message(bad), message(good)], {
			testEnv: emailFailingFor("blocked@x.test"),
		});
		expect(retried).toEqual(["m0"]);
		expect(acked).toEqual(["m1"]);
	});
});

describe("hourly cap", () => {
	const send = vi.fn();
	const testEnv = { ...env, NOTIFICATIONS: { send } as unknown as Env["NOTIFICATIONS"] };

	beforeEach(() => {
		send.mockReset();
	});

	it("holds back what's over the cap and sends it as one summary", async () => {
		const service = await setup("busy@x.test");
		const alert = (transition: Transition = "open") =>
			message(service, {}, { transition, hourlyCap: 2 });

		await deliver([alert()], { testEnv });
		vi.setSystemTime(Date.now() + 10 * 60_000);
		await deliver([alert(), alert(), alert("resolved"), alert()], { testEnv });
		expect(await sentTo("busy@x.test")).toHaveLength(2);
		expect((await logFor("busy@x.test")).map((n) => n.status)).toEqual([
			"sent",
			"sent",
			"capped",
			"capped",
			"capped",
		]);
		expect(send).toHaveBeenCalledTimes(1);
		const [summary, options] = send.mock.calls[0];
		expect(options).toEqual({ delaySeconds: 50 * 60 });

		vi.setSystemTime(Date.now() + 50 * 60_000);
		await deliver([summary], { testEnv });
		await deliver([summary], { testEnv });
		const received = await sentTo("busy@x.test");
		expect(received).toHaveLength(3);
		expect(received[2].subject).toBe("1 more alert, over your hourly limit");
		const url = `https://flarebell.test/admin/alerts/incident-${service}`;
		expect(received[2].text).toContain(
			`- TypeError in GET /projects/:id\n  ${service}. Still open, 0 errors, the last one at 00:00 UTC on 1 Jan 1970.\n  ${url}\n`
		);
		expect(received[2].text.split(url)).toHaveLength(2);
		expect(received[2].html).toContain(`<a href="${url}"`);

		vi.setSystemTime(Date.now() + 60 * 60_000);
		await deliver([alert()], { testEnv });
		expect(await sentTo("busy@x.test")).toHaveLength(4);
	});

	it("caps each recipient separately", async () => {
		const first = await setup("both@x.test");
		const second = await setup("both@x.test", "one@x.test");
		await deliver([message(first, {}, { hourlyCap: 1 })], { testEnv });
		await deliver([message(second, {}, { hourlyCap: 1 })], { testEnv });
		expect(await sentTo("both@x.test")).toHaveLength(1);
		expect(await sentTo("one@x.test")).toHaveLength(1);
	});

	it("leaves someone who left the team out of the summary", async () => {
		const service = await setup("leaver@x.test");
		const alert = () => message(service, {}, { hourlyCap: 1 });
		await deliver([alert(), alert()], { testEnv });
		await env.DB.prepare("DELETE FROM team_members WHERE email = 'leaver@x.test'").run();
		await deliver([send.mock.calls[0][0]], { testEnv });
		expect(await sentTo("leaver@x.test")).toHaveLength(1);
	});
});

describe("test emails and the hourly cap", () => {
	it("doesn't count test emails towards the limit", async () => {
		const service = await setup("tester@x.test");
		const at = Math.floor(Date.now() / 1000);
		for (let i = 0; i < 3; i++) {
			await env.DB.prepare(
				`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
				VALUES (?, 'default', NULL, ?, 'tester@x.test', 'test', 'sent', ?)`
			)
				.bind(crypto.randomUUID(), `test:${service}:${at - i}`, at - i)
				.run();
		}
		for (let i = 0; i < 3; i++) await deliver([message(service, {}, { hourlyCap: 2 })]);
		expect(await sentTo("tester@x.test")).toHaveLength(2);
		const alerts = (await logFor("tester@x.test")).filter((n) => n.transition !== "test");
		expect(alerts.map((n) => n.status)).toEqual(["sent", "sent", "capped"]);
	});
});

describe("rendering", () => {
	const SHOP = { id: "t1", name: "Shop" };
	const render = (
		overrides: Partial<NotificationMessage["incident"]> = {},
		transition: Transition = "open",
		team = SHOP
	) =>
		renderAlert(
			message("projektor-api", overrides, { transition }),
			team,
			"https://flarebell.test"
		);

	it("writes an alert with counts, version, the top of the stack and a link", () => {
		const { subject, text } = render();
		expect(subject).toBe("projektor-api: TypeError in GET /projects/:id");
		expect(text.split("\n")).toEqual([
			"TypeError in GET /projects/:id",
			"New in projektor-api",
			"",
			"Cannot read properties of undefined",
			"",
			"312 errors since 14:02 UTC on 18 Dec 2026.",
			"First seen 14:02 UTC on 18 Dec 2026 on version v0.14.0 (a1b2c3).",
			"",
			"See the alert: https://flarebell.test/admin/alerts/incident-projektor-api",
			"",
			"TypeError: Cannot read properties of undefined",
			"  at frame0 (src/a.ts:0:1)",
			"  at frame1 (src/a.ts:1:1)",
			"  at frame2 (src/a.ts:2:1)",
			"  at frame3 (src/a.ts:3:1)",
			"  at frame4 (src/a.ts:4:1)",
			"",
			"You got this because you're on Shop team in Flarebell. Change who gets these alerts: https://flarebell.test/admin/team/t1",
			"",
		]);
	});

	it("reads well for an error with no message", () => {
		const { text } = render({
			error: { name: "TypeError", message: "", stack: "    at a (src/a.ts:1:1)" },
		});
		expect(text.split("\n").slice(2)).toEqual([
			"",
			"312 errors since 14:02 UTC on 18 Dec 2026.",
			"First seen 14:02 UTC on 18 Dec 2026 on version v0.14.0 (a1b2c3).",
			"",
			"See the alert: https://flarebell.test/admin/alerts/incident-projektor-api",
			"",
			"TypeError",
			"  at a (src/a.ts:1:1)",
			"",
			"You got this because you're on Shop team in Flarebell. Change who gets these alerts: https://flarebell.test/admin/team/t1",
			"",
		]);
	});

	it("says when late errors happened", () => {
		const since = message("projektor-api").incident.since;
		const late = (lastSeenAt: number, count: number, transition: Transition = "open") =>
			renderAlert(
				{
					...message("projektor-api", { count, since, lastSeenAt }, { transition }),
					at: since + 3600,
				},
				SHOP,
				"https://flarebell.test"
			)
				.text.split("\n\n")[2]
				.split("\n")[0];
		expect(late(since, 1)).toBe("1 error at 14:02 UTC on 18 Dec 2026, received late.");
		expect(late(since + 120, 5)).toBe(
			"5 errors between 14:02 and 14:04 UTC on 18 Dec 2026, received late."
		);
		expect(late(since, 1, "regressed")).toBe(
			"This was resolved and is failing again: 1 error at 14:02 UTC on 18 Dec 2026, received late."
		);
		expect(late(since + 3600 - 300, 5)).toBe("5 errors since 14:02 UTC on 18 Dec 2026.");
	});

	it("shows the first five frames of an Elixir stack", () => {
		const stack = [
			"    (my_app 0.1.0) lib/my_app/worker.ex:21: MyApp.Worker.perform/1",
			"    lib/my_app/x.ex:3: MyApp.X.run/0",
			"    (stdlib 5.2) gen_server.erl:1095: :gen_server.try_handle_call/4",
			"    (stdlib 5.2) gen_server.erl:1124: :gen_server.handle_msg/6",
			"    (stdlib 5.2) proc_lib.erl:241: :proc_lib.init_p_do_apply/3",
			"    (my_app 0.1.0) lib/my_app/never.ex:9: MyApp.Never.shown/0",
		].join("\n");
		const { text } = render({ error: { name: "RuntimeError", message: "boom", stack } });
		expect(text.split("\n").slice(10, 17)).toEqual([
			"RuntimeError: boom",
			"  (my_app 0.1.0) lib/my_app/worker.ex:21: MyApp.Worker.perform/1",
			"  lib/my_app/x.ex:3: MyApp.X.run/0",
			"  (stdlib 5.2) gen_server.erl:1095: :gen_server.try_handle_call/4",
			"  (stdlib 5.2) gen_server.erl:1124: :gen_server.handle_msg/6",
			"  (stdlib 5.2) proc_lib.erl:241: :proc_lib.init_p_do_apply/3",
			"",
		]);
	});

	describe("stacks from other languages", () => {
		const shown = (stack: string) => {
			const lines = render({ error: { name: "Error", message: "m", stack } }).text.split("\n");
			return lines.slice(10, lines.indexOf("", 10));
		};
		const pyFrames = (names: string[]) =>
			names.flatMap((n, i) => [
				`  File "/app/${n}.py", line ${i + 1}, in ${n}`,
				`    ${n}()`,
				"    ~~~^^",
			]);

		it("shows the last five frames of a Python traceback, in their order", () => {
			const stack = [
				"Traceback (most recent call last):",
				...pyFrames(["main", "orders", "pay", "tax", "round", "total", "currency"]),
				"KeyError: 'eur'",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				'  File "/app/pay.py", line 3, in pay',
				'  File "/app/tax.py", line 4, in tax',
				'  File "/app/round.py", line 5, in round',
				'  File "/app/total.py", line 6, in total',
				'  File "/app/currency.py", line 7, in currency',
			]);
		});

		it("uses the frames of the last Python traceback when exceptions are chained", () => {
			const stack = [
				"Traceback (most recent call last):",
				...pyFrames(["first", "second"]),
				"KeyError: 'eur'",
				"",
				"During handling of the above exception, another exception occurred:",
				"",
				"Traceback (most recent call last):",
				...pyFrames(["main", "handler"]),
				"RuntimeError: failed",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				'  File "/app/main.py", line 1, in main',
				'  File "/app/handler.py", line 2, in handler',
			]);
		});

		it("shows the first five frames of a Ruby 3.4 backtrace", () => {
			const stack = [
				"/app/total.rb:42:in 'Total#currency': key not found (KeyError)",
				"\tfrom /app/total.rb:30:in 'Total#amount'",
				"\tfrom /app/orders.rb:18:in 'block in Orders#sum'",
				"\tfrom /app/orders.rb:17:in 'Array#each'",
				"\tfrom /app/orders.rb:17:in 'Orders#sum'",
				"\tfrom /app/never.rb:1:in '<main>'",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  /app/total.rb:42:in 'Total#currency'",
				"  /app/total.rb:30:in 'Total#amount'",
				"  /app/orders.rb:18:in 'block in Orders#sum'",
				"  /app/orders.rb:17:in 'Array#each'",
				"  /app/orders.rb:17:in 'Orders#sum'",
			]);
		});

		it("shows an older Ruby backtrace with backtick quotes", () => {
			const stack = [
				"/app/total.rb:42:in `currency'",
				"/app/total.rb:30:in `amount'",
				"/app/orders.rb:17:in `each'",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  /app/total.rb:42:in `currency'",
				"  /app/total.rb:30:in `amount'",
				"  /app/orders.rb:17:in `each'",
			]);
		});

		it("joins each Go function with its file and line, and leaves out the panic machinery", () => {
			const stack = [
				"goroutine 1 [running]:",
				"runtime/debug.Stack()",
				"\t/usr/local/go/src/runtime/debug/stack.go:26 +0x5e",
				"panic({0x1234, 0xc000012345})",
				"\t/usr/local/go/src/runtime/panic.go:770 +0x132",
				"main.total(...)",
				"\t/app/total.go:42 +0x1d",
				"main.pay(0xc000010000)",
				"\t/app/pay.go:18 +0x45",
				"main.orders()",
				"\t/app/orders.go:9 +0x2a",
				"main.tax()",
				"\t/app/tax.go:7 +0x2a",
				"main.round()",
				"\t/app/round.go:5 +0x2a",
				"main.never()",
				"\t/app/never.go:3 +0x2a",
				"main.main()",
				"\t/app/main.go:3 +0x2a",
				"exit status 2",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  main.total(...) /app/total.go:42",
				"  main.pay(0xc000010000) /app/pay.go:18",
				"  main.orders() /app/orders.go:9",
				"  main.tax() /app/tax.go:7",
				"  main.round() /app/round.go:5",
			]);
		});

		it("shows the first five frames of a PHP trace and leaves out {main}", () => {
			const stack = [
				"#0 /app/Orders.php(18): Total->currency()",
				"#1 /app/Orders.php(12): Total->amount(3)",
				"#2 /app/Pay.php(9): Orders->sum()",
				"#3 /app/Tax.php(7): Pay->run()",
				"#4 /app/Round.php(5): Tax->apply()",
				"#5 /app/never.php(3): Round->go()",
				"#6 {main}",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  #0 /app/Orders.php(18): Total->currency()",
				"  #1 /app/Orders.php(12): Total->amount(3)",
				"  #2 /app/Pay.php(9): Orders->sum()",
				"  #3 /app/Tax.php(7): Pay->run()",
				"  #4 /app/Round.php(5): Tax->apply()",
			]);
		});

		it("shows the first five frames of a Java trace that has a Caused by", () => {
			const stack = [
				"java.lang.IllegalStateException: boom",
				"\tat app.Total.currency(Total.java:42)",
				"\tat app.Total.amount(Total.java:30)",
				"\tat app.Orders.sum(Orders.java:18)",
				"\tat app.Pay.run(Pay.java:9)",
				"\tat app.Tax.apply(Tax.java:7)",
				"Caused by: java.lang.NullPointerException",
				"\tat app.Never.shown(Never.java:3)",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  at app.Total.currency(Total.java:42)",
				"  at app.Total.amount(Total.java:30)",
				"  at app.Orders.sum(Orders.java:18)",
				"  at app.Pay.run(Pay.java:9)",
				"  at app.Tax.apply(Tax.java:7)",
			]);
		});

		it("shows the first five frames of a C# trace", () => {
			const stack = [
				"System.InvalidOperationException: boom",
				"   at App.Total.Currency() in /app/Total.cs:line 42",
				"   at App.Total.Amount() in /app/Total.cs:line 30",
				"   at App.Orders.Sum() in /app/Orders.cs:line 18",
				"   at App.Pay.Run() in /app/Pay.cs:line 9",
				"   at App.Tax.Apply() in /app/Tax.cs:line 7",
				"   at App.Never.Shown() in /app/Never.cs:line 3",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  at App.Total.Currency() in /app/Total.cs:line 42",
				"  at App.Total.Amount() in /app/Total.cs:line 30",
				"  at App.Orders.Sum() in /app/Orders.cs:line 18",
				"  at App.Pay.Run() in /app/Pay.cs:line 9",
				"  at App.Tax.Apply() in /app/Tax.cs:line 7",
			]);
		});

		it("shows a Rust frame as its function with file and line, skipping the standard library", () => {
			const stack = [
				"   0: rust_begin_unwind",
				"             at /rustc/abc123/library/std/src/panicking.rs:645:5",
				"   1: core::panicking::panic_fmt",
				"             at /rustc/abc123/library/core/src/panicking.rs:72:14",
				"   2: app::total",
				"             at ./src/total.rs:42:5",
				"   3: app::orders::sum",
				"             at ./src/orders.rs:18:9",
				"   4: app::pay",
				"             at ./src/pay.rs:9:5",
				"   5: app::tax",
				"             at ./src/tax.rs:7:5",
				"   6: app::round",
				"             at ./src/round.rs:5:5",
				"   7: app::never",
				"             at ./src/never.rs:3:5",
			].join("\n");
			expect(shown(stack)).toEqual([
				"Error: m",
				"  2: app::total at ./src/total.rs:42:5",
				"  3: app::orders::sum at ./src/orders.rs:18:9",
				"  4: app::pay at ./src/pay.rs:9:5",
				"  5: app::tax at ./src/tax.rs:7:5",
				"  6: app::round at ./src/round.rs:5:5",
			]);
		});

		it.each([
			["numbered code lines", "  1: const x = 1;\n  2: const y = x;"],
			[
				"a Python traceback",
				'Traceback (most recent call last):\n  File "/app/a.py", line 1, in a',
			],
			["a numbered list", "#1 first problem\n#2 second problem"],
		])("keeps JavaScript and Elixir frames when the message quotes %s", (_, quoted) => {
			const js = "    at total (src/total.ts:42:5)";
			const elixir = "    (app 1.0.0) lib/app/total.ex:42: App.Total.currency/1";
			expect(shown(`Error: ${quoted}\n${js}`)).toEqual(["Error: m", `  ${js.trim()}`]);
			if (!quoted.startsWith("Traceback")) {
				expect(shown(`** (KeyError) ${quoted}\n${elixir}`)).toContain(`  ${elixir.trim()}`);
			}
		});

		it.each([
			["Firefox", ["showTotal@URL:1:64", "run/<@URL:1:145", "async*boot@URL:1:189"]],
			["Safari", ["showTotal@URL:1:64", "@URL:1:145", "global code@URL:1:189"]],
			["a browser's own code", ["forEach@[native code]", "run@URL:1:145"]],
		])("shows the frames of a stack from %s", (_, given) => {
			const frames = given.map((f) => f.replace("URL", "https://shop.example/assets/app.js"));
			expect(shown(`${frames.join("\n")}\n`)).toEqual([
				"Error: m",
				...frames.map((frame) => `  ${frame}`),
			]);
		});

		it("shows only the name and message of an unrecognised stack", () => {
			expect(shown("something went wrong\nin some way")).toEqual(["Error: m"]);
		});

		it.each([
			["Ruby", `${"1".repeat(4000)}:in `],
			["Go", `\t${"a.go".repeat(1000)}`],
			["Python", `File "${"\\".repeat(4000)}`],
			["Rust", `${" ".repeat(4000)}1: `],
		])("handles a hostile %s line", (_, line) => {
			expect(shown(`${line}\n`.repeat(2))).toEqual(["Error: m"]);
		});
	});

	it("leaves a multi-line JavaScript message out of the frames", () => {
		const stack = "Error: first line\nlib/a.js:3: second line\n    at frame0 (src/a.ts:0:1)";
		const { text } = render({ error: { name: "Error", message: "m", stack } });
		expect(text).toContain("Error: m\n  at frame0 (src/a.ts:0:1)\n");
		expect(text).not.toContain("second line");
	});

	it.each<[Transition, string, string]>([
		["still_firing", "Still failing", "1,240 errors since"],
		["resolved", "Resolved", "1,240 errors between"],
		["regressed", "Back again", "This was resolved and is failing again: 1,240 errors since"],
	])("says so when an incident is %s, under the same subject", (transition, state, summary) => {
		const { subject, text, html } = render({ count: 1240 }, transition);
		expect(subject).toBe(render().subject);
		expect(html).toMatch(new RegExp(`^<div style="display:none[^>]*>${state}: `));
		expect(text).toContain(summary);
	});

	it("copes with a lone 5xx that has no exception or version", () => {
		const { text } = render({ count: 1, error: undefined, firstSeenVersion: undefined });
		expect(text).toContain(
			"1 error since 14:02 UTC on 18 Dec 2026.\nFirst seen 14:02 UTC on 18 Dec 2026."
		);
	});

	it("names the environment when it isn't production", () => {
		expect(render({ environment: "staging" }).subject).toMatch(/^projektor-api \(staging\): /);
	});

	it.each<[Transition, string]>([
		["open", "New in projektor-api"],
		["still_firing", "Still failing in projektor-api"],
		["regressed", "Back again in projektor-api"],
		["resolved", "Resolved in projektor-api"],
	])("puts the title and the %s wording in the header", (transition, sub) => {
		const { html } = render({}, transition);
		expect(html).toMatch(/<h1 [^>]*>TypeError in GET \/projects\/:id<\/h1>/);
		expect(html).toContain(`>${sub}</p>`);
	});

	it("uses a yellow header with a crimson heading while an alert is active", () => {
		const { html } = render({}, "still_firing");
		expect(html).toContain('bgcolor="#f4d320"');
		expect(html).toMatch(/<h1 [^>]*color:#c4122f/);
		expect(html).not.toContain("#eee5d8");
	});

	it("uses a beige header with a brown heading when resolved", () => {
		const { html } = render({}, "resolved");
		expect(html).toContain('bgcolor="#eee5d8"');
		expect(html).toMatch(/<h1 [^>]*color:#43271c/);
		expect(html).not.toContain("#f4d320");
	});

	it.each<Transition>(["open", "resolved"])(
		"puts the mark from the public URL beside the name, above the title, when %s",
		(transition) => {
			const { html } = render({}, transition);
			expect(html).toMatch(
				/<img src="https:\/\/flarebell\.test\/mark\.png" alt="" width="20" height="28"[^>]*><\/td><td [^>]*>Flarebell<\/td>.*<h1 /
			);
		}
	);

	it("puts the mark in emails that only get a link", () => {
		const link = "https://alerts.example.com/verify/abc";
		for (const { html } of [
			renderConfirmation("web", link),
			renderTest("my-api", link),
			renderSelfError("consumer", { name: "Error", message: "m" }, link),
		]) {
			expect(html).toContain('<img src="https://alerts.example.com/mark.png" alt=""');
		}
	});

	it("shows the environment in the header wording", () => {
		expect(render({ environment: "staging" }).html).toContain(
			">New in projektor-api (staging)</p>"
		);
	});

	it("gives the alert a button, with the address only in plain text", () => {
		const url = "https://flarebell.test/admin/alerts/incident-projektor-api";
		const { html } = render();
		expect(html).toContain(`<a href="${url}" style="display:block`);
		expect(html).toContain(">See the alert</a>");
		expect(html).not.toContain(`>${url}</a>`);
		expect(html).toContain('bgcolor="#c4122f"');
	});

	it("shows the stack in a monospace block, except when resolved", () => {
		expect(render().html).toContain("<pre ");
		expect(render({}, "resolved").html).not.toContain("<pre ");
	});

	it("previews what happened and the error, then shows it above the button and the stack", () => {
		const { html } = render();
		const message = "Cannot read properties of undefined";
		expect(html).toMatch(new RegExp(`^<div style="display:none[^>]*>New: ${message}</div>`));
		const at = (part: string) => html.indexOf(part, html.indexOf("<table"));
		expect(at(message)).toBeLessThan(at("312 errors"));
		expect(at("312 errors")).toBeLessThan(at("See the alert"));
		expect(at("See the alert")).toBeLessThan(at("<pre "));
	});

	it.each([
		[37 * 60, "between 14:02 and 14:39 UTC on 18 Dec 2026"],
		[24 * 3600, "between 14:02 UTC on 18 Dec 2026 and 14:02 UTC on 19 Dec 2026"],
	])("writes a span of %i seconds", (seconds, span) => {
		const since = message("projektor-api").incident.since;
		expect(render({ lastSeenAt: since + seconds }, "resolved").text).toContain(`${span}, none`);
	});

	const above = (html: string) => html.slice(0, html.indexOf("See the alert"));

	it("cuts a long message above the button and keeps it whole below", () => {
		const long = `${"x".repeat(300)}END`;
		const { html } = render({ error: { name: "Error", message: long, stack: "at f (a.ts:1:1)" } });
		expect(above(html)).toContain(`>${"x".repeat(199)}…</p>`);
		expect(above(html)).not.toContain("x".repeat(200));
		expect(html.slice(html.indexOf("<pre "))).toContain(long);
	});

	it("puts a message with several lines on one line above the button", () => {
		const { html, text } = render({
			error: { name: "ZodError", message: "[\n  {\n    1\n  }\n]", stack: "at f (a.ts:1:1)" },
		});
		expect(above(html)).toContain(">[ { 1 } ]</p>");
		expect(text).toContain("ZodError: [\n  {\n    1\n  }\n]");
	});

	it("still shows a long message in full when there is no stack", () => {
		const long = `${"y".repeat(300)}END`;
		const { html, text } = render({ error: { name: "Error", message: long } });
		expect(html.slice(html.indexOf("<pre "))).toContain(long);
		expect(text).toContain(`Error: ${long}`);
	});

	it.each<Transition>(["open", "still_firing", "still_open", "regressed", "resolved"])(
		"ends by saying why you got it when an alert is %s",
		(transition) => {
			const { text, html } = render({}, transition);
			const why = "You got this because you're on Shop team in Flarebell.";
			expect(text.trimEnd().split("\n").at(-1)).toBe(
				`${why} Change who gets these alerts: https://flarebell.test/admin/team/t1`
			);
			const last = html.slice(html.lastIndexOf("<p "));
			expect(last).toContain(why.replace("'", "&#39;"));
			expect(last).toMatch(
				/<a href="https:\/\/flarebell\.test\/admin\/team\/t1"[^>]*>Change who gets these alerts<\/a>/
			);
			expect(last).not.toContain("display:block");
			expect(html).toMatch(/display:block[^>]*>See the alert<\/a>/);
		}
	);

	it("doesn't say team twice for a team whose name ends with it", () => {
		const { text } = render({}, "open", { id: "t1", name: "Shop team" });
		expect(text).toContain("you're on Shop team in Flarebell.");
	});

	it("escapes the team name", () => {
		const { html } = render({}, "open", { id: "t1", name: "<b>Shop</b>" });
		expect(html).not.toContain("<b>");
		expect(html).toContain("on &#60;b&#62;Shop&#60;/b&#62; team in Flarebell.");
	});

	it("escapes the app name", () => {
		const { html } = render({ serviceName: "<b>shop</b>" });
		expect(html).not.toContain("<b>");
		expect(html).toContain("New in &#60;b&#62;shop&#60;/b&#62;");
	});

	it("escapes the title in the heading", () => {
		const { html } = render({ title: "<script>alert(1)</script>" });
		expect(html).not.toContain("<script>");
		expect(html).toContain("&#60;script&#62;alert(1)&#60;/script&#62;</h1>");
	});

	it("escapes HTML and keeps the subject on one line", () => {
		const { subject, html } = render({
			title: "Evil\r\nBcc: x@x.test",
			error: { name: "Error", message: '<img src=x onerror="alert(1)">' },
		});
		expect(subject).toBe("projektor-api: Evil Bcc: x@x.test");
		expect(html).not.toContain("<img src=x");
		expect(html).toContain("&#60;img src=x onerror=&#34;alert(1)&#34;&#62;");
	});
});

describe("Flarebell's own errors", () => {
	it("only logs when no operator is set", async () => {
		await reportSelf({ ...env, OPERATOR_EMAIL: "" }, "notifier", "not even an Error");
		expect(await emails.sent()).toEqual([]);
	});
});

describe("the code positions of a stack", () => {
	it("leaves out a message at the end of a Python traceback that looks like one", () => {
		const message = 'bad input\n  File "/stranger.py", line 1, in wrote';
		const stack = [
			"Traceback (most recent call last):",
			'  File "/app/a.py", line 2, in run',
			"    go()",
			`ValueError: ${message}`,
		].join("\n");

		expect(stackFrames({ name: "ValueError", message, stack }, 20)).toEqual([
			'File "/app/a.py", line 2, in run',
		]);
	});

	it.each([
		[
			"PHP",
			[
				"#0 /app/Login.php(12): Login->check('sam@marker.test', 'marker)(')",
				"#1 [internal function]: handle('marker')",
				"#2 /app/My Shop/index.php(3): {closure}('marker')",
				"#3 {main}",
			],
			[
				"#0 /app/Login.php(12): Login->check()",
				"#1 [internal function]: handle()",
				"#2 /app/My Shop/index.php(3): {closure}()",
			],
		],
		[
			"Go",
			[
				"goroutine 1 [running]:",
				"main.(*Server).handle(0xmarker, {0x1, 0x2})",
				"\t/app/server.go:12 +0x1d",
				"main.run[...](0xmarker)",
				"\t/app/main.go:3",
			],
			["main.(*Server).handle() /app/server.go:12", "main.run[...]() /app/main.go:3"],
		],
		[
			"Elixir",
			[
				'    (shop 1.0.0) lib/shop/login.ex:12: Shop.Login.check("marker", ")")',
				'    lib/shop/x.ex:3: anonymous fn("marker") in Shop.X.run/0',
				"    (shop 1.0.0) lib/shop/y.ex:4: Shop.Y.run/2",
				'    (erts 14.0) :erlang.binary_to_integer("12:30: marker")',
			],
			[
				"(shop 1.0.0) lib/shop/login.ex:12: Shop.Login.check()",
				"lib/shop/x.ex:3: anonymous fn()",
				"(shop 1.0.0) lib/shop/y.ex:4: Shop.Y.run/2",
			],
		],
		[
			"Python",
			["Traceback (most recent call last):", "  File \"/app/a.py\", line 2, in check('marker')"],
			['File "/app/a.py", line 2, in check'],
		],
		["Ruby", ["/app/a.rb:4:in 'Login#check' ('marker')"], ["/app/a.rb:4:in 'Login#check'"]],
		[
			"Firefox",
			[
				'check("marker")@https://shop.test/a.js:1:2',
				'load("marker"@https://shop.test/a.js:3:4',
				'run("a@https://marker")@https://shop.test/a.js:5:6',
			],
			[
				"check()@https://shop.test/a.js:1:2",
				"load()@https://shop.test/a.js:3:4",
				"run()@https://shop.test/a.js:5:6",
			],
		],
	])("leaves the arguments out of %s frames", (_, lines, frames) => {
		const error = { name: "Error", message: "", stack: lines.join("\n") };

		expect(stackFrames(error, 20)).toEqual(frames);
	});
});
