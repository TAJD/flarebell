import type { Page, Response } from "@playwright/test";
import axe, { type AxeResults } from "axe-core";
import type { Env } from "../../src/env";
import { expect, freshData, press, test } from "./fixtures";
import { ALERTS, LONG_HOOK, LONG_KEY_NAME, LONG_NAME, MUTED, seed, VERIFY } from "./seed";

const MAX_BYTES = 24_000;
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];
const AXE_RUN = `axe.run(document, { runOnly: { type: "tag", values: ${JSON.stringify(AXE_TAGS)} } })`;

interface Case {
	name: string;
	open: (page: Page) => Promise<Response | null>;
	/** Shown at both widths, so the scan can't pass on the wrong page. */
	see: string | RegExp;
	status?: number;
}

const at = (path: string) => (page: Page) => page.goto(path);

const submit = (path: string, button: string, fill?: (page: Page) => Promise<void>) => {
	return async (page: Page) => {
		await page.goto(path);
		await fill?.(page);
		return press(page, button);
	};
};

function scan(cases: Case[]) {
	for (const { name, open, see, status = 200 } of cases) {
		test(name, async ({ page }) => {
			const response = await open(page);
			expect(response?.status()).toBe(status);
			await expect(page.getByText(see).filter({ visible: true }).first()).toBeVisible();

			const html = (await response?.text()) ?? "";
			// An alert has the one script that copies its text.
			expect(html.split("<script").length - 1).toBe(html.includes('id="copied"') ? 1 : 0);
			// axe is only put in the page itself, so a frame would go unscanned.
			expect(html).not.toContain("<iframe");
			expect(Buffer.byteLength(html)).toBeLessThan(MAX_BYTES);
			const overflow = await page.evaluate("document.documentElement.scrollWidth - innerWidth");
			expect(overflow, "scrolls sideways").toBeLessThanOrEqual(0);

			await page.evaluate(axe.source);
			for (const colorScheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme });
				const { violations } = await page.evaluate<AxeResults>(AXE_RUN);
				const found = violations.flatMap((v) =>
					v.nodes.map((n) => `${v.id}: ${n.target.join(" ")}`)
				);
				expect(found, colorScheme).toEqual([]);
			}
		});
	}
}

test.describe("with nothing set up", () => {
	test.beforeAll(({ server }) => freshData(server));

	scan([
		{ name: "alert list", open: at("/admin/alerts"), see: "There are no alerts yet" },
		{ name: "app list", open: at("/admin/apps"), see: "No apps are connected yet" },
		{ name: "connect form", open: at("/admin/apps/new"), see: "First email address" },
		{ name: "no teams", open: at("/admin/team"), see: "There are no teams yet." },
		{ name: "no keys", open: at("/admin/keys"), see: "There are no keys." },
		{ name: "status", open: at("/admin/status"), see: "No email has been sent yet." },
		{ name: "key with no app", open: at("/admin/keys/new"), see: "none is connected yet" },
		{
			name: "connect form with errors",
			open: submit("/admin/apps/new", "Connect app"),
			see: "There is a problem",
			status: 422,
		},
		{ name: "page not found", open: at("/nowhere"), see: "nothing at this address", status: 404 },
		{
			name: "expired confirmation link",
			open: at("/verify/gone"),
			see: "This link no longer works",
			status: 404,
		},
	]);
});

test.describe("with apps and alerts", () => {
	test.beforeAll(async ({ server }) => {
		await freshData(server);
		await seed(server);
	});

	test("the first alert starts high up on a phone", async ({ page, viewport }) => {
		test.skip(viewport?.width !== 390);
		await page.goto("/admin/alerts");
		const first = await page.locator(".row").first().boundingBox();
		expect(first?.y).toBeLessThan(367);
	});

	test("the menu fits on one line", async ({ page }) => {
		await page.goto("/admin/team");
		const links = await page.getByRole("navigation").getByRole("link").all();
		const tops = await Promise.all(links.map(async (link) => (await link.boundingBox())?.y));
		expect(tops).toHaveLength(4);
		expect(new Set(tops).size).toBe(1);
	});

	scan([
		{ name: "alert list", open: at("/admin/alerts"), see: ALERTS.regressed },
		{ name: "acknowledged alerts", open: at("/admin/alerts?state=acked"), see: ALERTS.acked },
		{ name: "resolved alerts", open: at("/admin/alerts?state=resolved"), see: /Resolved by a-/ },
		{
			name: "muted alerts",
			open: at("/admin/alerts?state=muted"),
			see: "Muted until someone unmutes it",
		},
		{
			name: "alert muted for a while",
			open: at("/admin/alerts/muted-week"),
			see: "No emails are sent about it",
		},
		{
			name: "alert muted until someone unmutes it",
			open: at("/admin/alerts/muted-forever"),
			see: "No emails are sent about it",
		},
		{
			name: "just muted",
			open: at("/admin/alerts?notice=muted&alert=muted-week"),
			see: MUTED["muted-week"],
		},
		{
			name: "already muted",
			open: at("/admin/alerts/muted-week?notice=stillmuted"),
			see: "was already muted",
		},
		{
			name: "nothing to review for an app",
			open: at("/admin/alerts?service=quiet-app"),
			see: "Nothing to review for quiet-app.",
		},
		{
			name: "alerts of one kind",
			open: at("/admin/alerts?state=resolved&kind=job"),
			see: ALERTS.resolved,
		},
		{
			name: "nothing to review of a kind",
			open: at("/admin/alerts?kind=job"),
			see: "Nothing to review for jobs.",
		},
		{ name: "open alert", open: at("/admin/alerts/open"), see: "waiting to be sent" },
		{ name: "note by a key", open: at("/admin/alerts/open"), see: /Note by Agent.*\(key\)/ },
		{ name: "keys", open: at("/admin/keys"), see: LONG_KEY_NAME },
		{ name: "key form", open: at("/admin/keys/new"), see: "It can always see alerts." },
		{
			name: "key refused",
			open: submit("/admin/keys/new", "Make key"),
			see: "Choose at least one app.",
			status: 422,
		},
		{
			name: "key name already used",
			open: submit("/admin/keys/new", "Make key", async (page) => {
				await page.getByLabel("Name", { exact: true }).fill("Old script");
				await page.getByLabel("my-api", { exact: true }).check();
			}),
			see: "Names aren't reused",
			status: 409,
		},
		{
			name: "key made",
			open: submit("/admin/keys/new", "Make key", async (page) => {
				const name = `Made at ${page.viewportSize()?.width} ${Date.now()}`;
				await page.getByLabel("Name", { exact: true }).fill(name);
				await page.getByLabel("my-api", { exact: true }).check();
			}),
			see: /^fbk_/,
		},
		{
			name: "key revoked",
			open: at("/admin/keys?notice=revoked"),
			see: "Key revoked.",
		},
		{
			name: "open alert with an email opened",
			open: async (page) => {
				const response = await page.goto("/admin/alerts/open");
				await page.locator("summary", { hasText: "waiting to be sent" }).click();
				return response;
			},
			see: "To oncall@example.com",
		},
		{
			name: "alert with its webhooks opened",
			open: async (page) => {
				const response = await page.goto("/admin/alerts/open");
				await page.locator("summary", { hasText: "Alert acknowledged" }).click();
				return response;
			},
			see: "Webhook PagerDuty",
		},
		{
			name: "note added",
			open: at("/admin/alerts/open?notice=noted"),
			see: "Note added.",
		},
		{
			name: "note refused",
			open: submit("/admin/alerts/open", "Add note", (page) =>
				page.getByLabel("Note", { exact: true }).fill("  ")
			),
			see: "Write the note first.",
			status: 400,
		},
		{
			name: "note lost to signing in",
			open: at("/admin/alerts/open/note"),
			see: "Your note wasn't saved.",
		},
		{ name: "regressed alert", open: at("/admin/alerts/regressed"), see: "Nobody was emailed:" },
		{
			name: "acknowledged alert",
			open: at("/admin/alerts/acked"),
			see: "Emails aren't sent for staging",
		},
		{
			name: "just acknowledged",
			open: at("/admin/alerts?notice=acked&alert=acked"),
			see: "Acknowledged:",
		},
		{ name: "resolved alert", open: at("/admin/alerts/resolved"), see: /Resolved by a-/ },
		{
			name: "just resolved",
			open: at("/admin/alerts?notice=resolved&alert=resolved"),
			see: "Marked as resolved:",
		},
		{
			name: "nothing to undo",
			open: at("/admin/alerts/resolved?notice=notundone"),
			see: "There is nothing to undo",
		},
		{
			name: "undo after signing in again",
			open: at("/admin/alerts?notice=undosignin&alert=resolved"),
			see: "press Undo again",
		},
		{
			name: "alert already resolved",
			open: at("/admin/alerts/resolved?notice=unchanged"),
			see: "Nothing changed",
		},
		{
			name: "action lost to signing in",
			open: at("/admin/alerts/open/ack"),
			see: "Nothing was changed",
		},
		{
			name: "observing alert",
			open: at("/admin/alerts/observing"),
			see: "This alert doesn't exist",
			status: 404,
		},
		{
			name: "expired alert",
			open: at("/admin/alerts/expired"),
			see: "This alert doesn't exist",
			status: 404,
		},
		{ name: "app list", open: at("/admin/apps"), see: "Not connected yet" },
		{ name: "connect form", open: at("/admin/apps/new"), see: "The people who get alerts" },
		{
			name: "connect form with errors",
			open: submit("/admin/apps/new", "Connect app"),
			see: "There is a problem",
			status: 422,
		},
		{
			name: "connect form with a taken name",
			open: submit("/admin/apps/new", "Connect app", (page) =>
				page.getByLabel("App name").fill("my-api")
			),
			see: "Open its setup page",
			status: 409,
		},
		{ name: "Worker app", open: at("/admin/apps/my-api"), see: "Latest test" },
		{
			name: "privacy level saved",
			open: at("/admin/apps/my-api?saved=privacy"),
			see: "Privacy level saved",
		},
		{
			name: "add a webhook",
			open: at("/admin/apps/my-api/webhooks/new"),
			see: "Starts with https://",
		},
		{
			name: "add a webhook with errors",
			open: submit("/admin/apps/my-api/webhooks/new", "Add webhook"),
			see: "There is a problem",
			status: 422,
		},
		{
			name: "webhook added",
			open: submit("/admin/apps/my-api/webhooks/new", "Add webhook", async (page) => {
				await page.getByLabel("Name", { exact: true }).fill("Chat");
				await page.getByLabel("Address").fill("https://hooks.example.net/chat");
			}),
			see: /^whsec_/,
		},
		{
			name: "webhook test failed",
			open: async (page) => {
				await page.goto("/admin/apps/my-api");
				await press(page, `Send a test to ${LONG_HOOK}`);
				return page.goto(page.url());
			},
			see: "it answered 500",
		},
		{
			name: "webhook removed",
			open: at("/admin/apps/my-api?webhook=removed"),
			see: "Webhook removed.",
		},
		{ name: "app nobody hears from", open: at("/admin/apps/my-shop"), see: "Nobody gets alerts" },
		{ name: "outside app without a key", open: at("/admin/apps/outside-new"), see: "Public key" },
		{
			name: "outside app with two keys",
			open: async (page) => {
				const response = await page.goto("/admin/apps/outside-full");
				await page.getByText("See the steps again").click();
				return response;
			},
			see: "two keys",
		},
		{
			name: "public key with an error",
			open: submit("/admin/apps/outside-new", "Add public key"),
			see: "Error:",
			status: 422,
		},
		{
			name: "confirmation sent",
			open: at("/admin/apps/my-api?email=sent"),
			see: "Confirmation email sent",
		},
		{
			name: "confirmation not allowed",
			open: at("/admin/apps/my-api?email=restricted"),
			see: "Confirmation email not sent",
		},
		{
			name: "test sent too soon",
			open: async (page) => {
				await page.goto("/admin/apps/my-api");
				await press(page, "Send a test email");
				await page.goto("/admin/apps/my-api");
				return press(page, "Send a test email");
			},
			see: "A test was sent less than a minute ago",
			status: 429,
		},
		{
			name: "alert settings",
			open: at("/admin/apps/my-api/alerts"),
			see: "Errors named /webhooks/*",
		},
		{
			name: "alert settings with no groups",
			open: at("/admin/apps/my-shop/alerts"),
			see: "All errors get the same settings",
		},
		{
			name: "alert settings saved",
			open: at("/admin/apps/my-api/alerts?saved=long"),
			see: "Settings saved",
		},
		{
			name: "settings for most errors",
			open: at("/admin/apps/my-api/alerts/main"),
			see: "When to alert",
		},
		{
			name: "settings for a group",
			open: at("/admin/apps/my-api/alerts/long"),
			see: "Its errors then get the settings",
		},
		{
			name: "new group with errors",
			open: submit("/admin/apps/my-api/alerts/new", "Save settings", async (page) => {
				await page.getByLabel("Name", { exact: true }).fill(LONG_NAME);
				await page.getByLabel("Number of errors").fill("none");
			}),
			see: "There is a problem",
			status: 422,
		},
		{
			name: "group that is already there",
			open: submit("/admin/apps/my-api/alerts/new", "Save settings", async (page) => {
				await page.getByLabel("Kind of error").selectOption("job");
				await page.getByLabel("Name", { exact: true }).fill(LONG_NAME);
			}),
			see: "Change that group instead",
			status: 409,
		},
		{
			name: "group not found",
			open: at("/admin/apps/my-api/alerts/gone"),
			see: "This group doesn't exist",
			status: 404,
		},
		{ name: "teams", open: at("/admin/team"), see: "Nobody gets alerts" },
		{ name: "team", open: at("/admin/team/platform"), see: "oncall@example.com gets alerts" },
		{ name: "team nobody confirmed on", open: at("/admin/team/shop"), see: "link has expired" },
		{ name: "team with long names", open: at("/admin/team/long"), see: "Delete this team" },
		{
			name: "added to a team",
			open: at("/admin/team/platform?added=m2&email=sent"),
			see: "new-starter@example.com was added.",
		},
		{
			name: "added someone already confirmed",
			open: at("/admin/team/platform?added=m1&email=already"),
			see: "Their alerts start now",
		},
		{
			name: "new link asked for too soon",
			open: at("/admin/team/platform?resent=m2&email=soon"),
			see: "and it still works",
		},
		{
			name: "team member with an error",
			open: submit("/admin/team/platform", "Add to team"),
			see: "There is a problem",
			status: 422,
		},
		{
			name: "team name with an error",
			open: submit("/admin/team/platform", "Rename", (page) =>
				page.getByLabel("Team name").fill("Shop")
			),
			see: "already exists",
			status: 409,
		},
		{
			name: "remove the last person",
			open: at("/admin/team/platform/members/m1/remove"),
			see: "They are the last person",
		},
		{ name: "delete a team", open: at("/admin/team/long/delete"), see: "can't be undone" },
		{ name: "team not found", open: at("/admin/team/gone"), see: "doesn't exist", status: 404 },
		{
			name: "change an app",
			open: at("/admin/apps/my-api/settings"),
			see: "drops its errors",
		},
		{
			name: "change an app that has keys",
			open: at("/admin/apps/outside-full/settings"),
			see: "Choosing this deletes the app's keys",
		},
		{
			name: "change an app, with errors",
			open: submit("/admin/apps/my-api/settings", "Save settings", async (page) => {
				await page.getByLabel("App name").fill("");
				await page.getByLabel("Environments").fill("");
			}),
			see: "Enter an environment",
			status: 422,
		},
		{
			name: "the kind of app changed",
			open: at("/admin/apps/outside-new?saved=kind"),
			see: "different steps to follow",
		},
		{
			name: "remove an app",
			open: at("/admin/apps/outside-full/remove"),
			see: "This deletes its alerts and their history, its alert settings and its keys",
		},
		{ name: "app removed", open: at("/admin/apps?notice=removed"), see: "App removed." },
		{ name: "app not found", open: at("/admin/apps/gone"), see: "doesn't exist", status: 404 },
		{
			name: "confirm an address",
			open: at(`/verify/${VERIFY.pending}`),
			see: "Get error alerts by email?",
		},
		{ name: "address confirmed", open: at(`/verify/${VERIFY.confirmed}`), see: "You're confirmed" },
	]);
});

test.describe("sending an alert to an agent", () => {
	test.describe.configure({ mode: "serial" });

	test.beforeAll(async ({ server }) => {
		await freshData(server);
		await seed(server);
	});

	const enter = async (page: Page, button: string) => {
		await page.getByRole("button", { name: button }).focus();
		await page.keyboard.press("Enter");
	};

	test.describe("without JavaScript", () => {
		test.use({ javaScriptEnabled: false });

		test("sets a project, sends an alert and stops by keyboard", async ({ page }) => {
			await page.goto("/admin/apps/my-api");
			await page.getByLabel("Projektor project key").focus();
			await page.keyboard.type("fb");
			await page.keyboard.press("Enter");
			await expect(page.getByRole("status")).toHaveText("Project saved.");

			await page.goto("/admin/alerts/open");
			await enter(page, "Send to agent");
			await expect(page.getByRole("link", { name: "FB-1" })).toBeVisible();

			await page.getByText("Prompt for Claude", { exact: true }).focus();
			await page.keyboard.press("Enter");
			const prompt = page.getByLabel("Prompt to copy");
			await expect(prompt).toBeVisible();
			await page.keyboard.press("Tab");
			await expect(prompt).toBeFocused();
			await page.keyboard.press("ControlOrMeta+A");
			const selected = await prompt.evaluate(
				(box: { value: string; selectionStart: number; selectionEnd: number }) =>
					box.value.slice(box.selectionStart, box.selectionEnd)
			);
			expect(selected).toMatch(/^Investigate this error[\s\S]*once the fix is live\.\n$/);

			await page.goto("/admin/projektor");
			await enter(page, "Stop sending");
			await expect(page.getByText("Sending is stopped.")).toBeVisible();
			await enter(page, "Start sending");
			await expect(page.getByText("Sending is running.")).toBeVisible();
		});
	});

	scan([
		{ name: "app with a project", open: at("/admin/apps/my-api"), see: "Save project" },
		{ name: "alert to send", open: at("/admin/alerts/resolved"), see: "Files a ticket in FB." },
		{
			name: "prompt for Claude",
			open: async (page) => {
				const response = await page.goto("/admin/alerts/resolved");
				await page.getByText("Prompt for Claude", { exact: true }).click();
				return response;
			},
			see: "Paste it into Claude Code",
		},
		{ name: "alert sent", open: at("/admin/alerts/open"), see: "Sent to an agent:" },
		{ name: "switch", open: at("/admin/projektor"), see: "Sending is running." },
		{
			name: "comment failed",
			open: at("/admin/alerts/regressed"),
			see: "The ticket wasn't told that this alert came back",
		},
		{
			name: "filing failed",
			open: async (page) => {
				await page.goto("/admin/apps/my-api");
				await page.getByLabel("Projektor project key").fill("DOWN");
				await press(page, "Save project");
				await page.goto("/admin/alerts/acked");
				await press(page, "Send to agent");
				return page.goto("/admin/alerts/acked");
			},
			see: "Filing failed: Projektor answered 500",
		},
	]);
});

test.describe("when Flarebell can't send email", () => {
	test.beforeAll(async ({ server }) => {
		await freshData(server);
		await seed(server);
		const { DB } = await server.getWorker<Env>().getEnv();
		const now = Math.floor(Date.now() / 1000);
		await DB.prepare(
			`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status,
				error, sent_at, failing_since)
			VALUES ('down', 'default', 'regressed', 'down', 'oncall@example.com', 'open', 'failed',
				'E_INTERNAL_SERVER_ERROR', ?1, ?1)`
		)
			.bind(now - 60)
			.run();
	});

	scan([
		{ name: "alert list", open: at("/admin/alerts"), see: "Flarebell can't send email." },
		{ name: "alert", open: at("/admin/alerts/open"), see: "Flarebell can't send email." },
		{ name: "status", open: at("/admin/status"), see: "alerts are waiting to be sent" },
	]);

	test.describe("without JavaScript", () => {
		test.use({ javaScriptEnabled: false });

		test("the banner leads to the Status page by keyboard", async ({ page }) => {
			await page.goto("/admin/alerts");
			const banner = page.getByRole("region", { name: "Problem with Flarebell" });
			await expect(banner).toBeVisible();
			await banner.getByRole("link", { name: "See the status" }).focus();
			await page.keyboard.press("Enter");
			await expect(page.getByRole("heading", { level: 1, name: "Status" })).toBeVisible();
			const menu = page.getByRole("navigation", { name: "Main" });
			await expect(menu.getByRole("link", { name: "Status" })).toHaveAttribute(
				"aria-current",
				"page"
			);
		});
	});
});

test.describe("the alert page's layout", () => {
	const TITLE = "TypeError in GET /organisations/:org/projects/:id";

	test.beforeAll(async ({ server }) => {
		await freshData(server);
		await seed(server);
		const { DB } = await server.getWorker<Env>().getEnv();
		const alert = (id: string, title: string, lastSeen: number) =>
			DB.prepare(
				`INSERT INTO incidents (id, org_id, service_id, environment, fingerprint, title, state, count,
					first_seen_at, last_seen_at, sample_r2_key, updated_at)
				VALUES (?1, 'default', 'my-api', 'production', ?1, ?2, 'open', 3, 1, ?3, 'with-stack', 1)`
			).bind(id, title, lastSeen);
		const emails = (id: string, reminders: number) =>
			["open", ...Array(reminders).fill("still_firing"), "resolved"].map((transition, i) =>
				DB.prepare(
					`INSERT INTO notifications (id, org_id, incident_id, message_id, recipient, transition, status, sent_at)
					VALUES (?1, 'default', ?2, ?1, 'oncall@example.com', ?3, 'sent', ?4)`
				).bind(`${id}-${i}`, id, transition, 1000 + i)
			);
		const now = Math.floor(Date.now() / 1000);
		await DB.batch([
			alert("two-lines", TITLE, now),
			alert("few-emails", "Few", now - 10),
			alert("many-emails", "Many", now - 20),
			...emails("few-emails", 1),
			...emails("many-emails", 24),
			// With the seeded two and the four above, 50: the oldest is the last one listed.
			...Array.from({ length: 44 }, (_, i) => alert(`filler-${i}`, `Filler ${i}`, now - 30 - i)),
			alert("last", "The last one", now - 6 * 3600),
		]);
	});

	test("shows the error on a phone's first screen", async ({ page, viewport }) => {
		test.skip(viewport?.width !== 390);
		await page.goto("/admin/alerts/two-lines");
		const title = await page.getByRole("heading", { level: 1 }).boundingBox();
		expect(title?.height).toBeGreaterThan(60);
		const message = page.getByText("Cannot read properties of undefined (").first();
		const box = await message.boundingBox();
		expect((box?.y ?? 0) + (box?.height ?? 0)).toBeLessThan(844);
	});

	test("is no longer for 26 emails than for 3", async ({ page }) => {
		const height = async (id: string) => {
			await page.goto(`/admin/alerts/${id}`);
			return (await page.locator(".detail").evaluate((el) => el.scrollHeight)) as number;
		};
		const few = await height("few-emails");
		expect(Math.abs((await height("many-emails")) - few)).toBeLessThanOrEqual(48);
	});

	test("copies the error and the prompt", async ({ page, context }) => {
		await context.grantPermissions(["clipboard-read", "clipboard-write"]);
		await page.goto("/admin/alerts/two-lines");
		// Windows gives lines back with its own endings.
		const copied = async () =>
			(await page.evaluate<string>("navigator.clipboard.readText()")).replaceAll("\r\n", "\n");
		await page.getByRole("button", { name: "Copy error" }).click();
		await expect(page.getByText("Error copied.")).toBeVisible();
		const error = await copied();
		expect(error).toMatch(/^TypeError: Cannot read properties of undefined \([\s\S]*\n +at /);
		expect(error.match(/Cannot read/g)).toHaveLength(1);
		await page.getByRole("button", { name: "Copy prompt for Claude" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByText("Prompt copied.")).toBeVisible();
		expect(await copied()).toMatch(/^Investigate this error[\s\S]*once the fix is live\.\n$/);
	});

	test("says so when the browser won't copy", async ({ page }) => {
		await page.addInitScript(
			"navigator.clipboard.writeText = () => Promise.reject(new Error('refused'))"
		);
		await page.goto("/admin/alerts/two-lines");
		await page.getByRole("button", { name: "Copy error" }).click();
		await expect(page.getByText("Select the text and copy it.")).toBeVisible();
	});

	test.describe("without JavaScript", () => {
		test.use({ javaScriptEnabled: false });

		test("shows no copy buttons, which would do nothing", async ({ page }) => {
			await page.goto("/admin/alerts/two-lines");
			await expect(page.getByRole("heading", { name: "Error", exact: true })).toBeVisible();
			await expect(page.getByRole("button", { name: /^Copy/ })).toHaveCount(0);
		});

		test("adds a note by keyboard", async ({ page }) => {
			await page.goto("/admin/alerts/two-lines");
			await page.getByLabel("Note", { exact: true }).focus();
			await page.keyboard.type("Rolled back to v1.2.2");
			await page.keyboard.press("Enter");
			await page.keyboard.type("Watching it.");
			await page.keyboard.press("Tab");
			await expect(page.getByRole("button", { name: "Add note" })).toBeFocused();
			await page.keyboard.press("Enter");
			await expect(page.getByRole("status")).toHaveText("Note added.");
			await expect(page.locator(".said")).toHaveText("Rolled back to v1.2.2\nWatching it.", {
				useInnerText: true,
			});
			await expect(page.getByText(/^Note by admin@example\.com, /)).toBeVisible();
		});
	});

	test("keeps the person's place on a desktop", async ({ page, viewport }) => {
		test.skip(viewport?.width !== 1280);
		await page.goto("/admin/alerts");
		const row = page.getByRole("link", { name: /The last one/ });
		await expect(page.locator(".row")).toHaveCount(50);
		await expect(row).not.toBeInViewport();
		await row.click();
		await expect(page.getByRole("heading", { level: 1, name: "The last one" })).toBeInViewport();
		await expect(row).toBeInViewport();
	});
});
