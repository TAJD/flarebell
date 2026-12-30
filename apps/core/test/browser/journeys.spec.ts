import { generateKeyPairSync } from "node:crypto";
import type { Page } from "@playwright/test";
import type { TestHarness } from "wrangler";
import type { Env } from "../../src/env";
import { expect, freshData, HOOKS, press, test } from "./fixtures";

const ALERT = "TypeError in GET /orders/:id";

/** The confirmation link in the email sent to an address, as the local email store holds it. */
async function confirmationLink(server: TestHarness, to: string): Promise<string> {
	const { url } = await server.listen();
	const emails = new URL("/cdn-cgi/local/explorer/api/local/email/sending", url);
	const read = async <T>(query = "") =>
		((await (await fetch(`${emails}${query}`)).json()) as { result: T }).result;
	const sent = await read<{ messageId: string; to: string[] }[]>();
	const id = sent.find((email) => email.to.includes(to))?.messageId ?? "";
	const { text } = await read<{ text: string }>(`?email_id=${encodeURIComponent(id)}`);
	const [link] = /\/verify\/[0-9a-f]{64}/.exec(text) ?? [];
	expect(link, `a confirmation link sent to ${to}`).toBeDefined();
	return link as string;
}

async function connectApp(page: Page) {
	await page.goto("/admin/apps");
	await page.getByRole("link", { name: "Connect your first app" }).click();
	await page.getByLabel("App name").fill("checkout");
	await page.getByLabel("A Cloudflare Worker that uses Hono").check();
	await page.getByLabel("New team name").fill("Payments");
	await page.getByLabel("First email address").fill("first@example.com");
	await page.getByLabel("On the first error").check();
	await press(page, "Connect app");
	await expect(page.getByRole("heading", { name: "checkout" })).toBeVisible();
	await expect(page.getByText("first@example.com: Waiting for them to confirm")).toBeVisible();
}

async function addMember(page: Page, email: string) {
	await page.getByLabel("Email address").fill(email);
	await page.keyboard.press("Enter");
	const notice = page.getByRole("status");
	await expect(notice).toContainText(`${email} was added.`);
	await expect(notice).toBeFocused();
}

test.beforeAll(({ server }) => freshData(server));

test("connect an app, add a team member, then handle its first alert", async ({ page, server }) => {
	await test.step("connect an app", () => connectApp(page));

	await test.step("add a team member, who confirms their address", async () => {
		const setup = page.url().split("?")[0];
		await page.getByRole("link", { name: "Payments" }).click();
		await addMember(page, "second@example.com");
		await page.goto(await confirmationLink(server, "second@example.com"));
		await press(page, "Confirm my address");
		await expect(page.getByText("You're confirmed")).toBeVisible();
		await page.goto(setup);
		await expect(page.getByText("second@example.com gets the alerts.")).toBeVisible();
	});

	await test.step("remove someone by keyboard, after being asked", async () => {
		const setup = page.url();
		await page.getByRole("link", { name: "Payments" }).click();
		await expect(page.getByText("second@example.com gets alerts for checkout.")).toBeVisible();
		await addMember(page, "third@example.com");
		await page.getByRole("link", { name: "Remove third@example.com" }).focus();
		await page.keyboard.press("Enter");
		await page.getByRole("button", { name: "Remove from team" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toContainText("They were removed");
		await expect(page.getByRole("status")).toBeFocused();
		await expect(page.getByText("third@example.com")).toHaveCount(0);
		await page.goto(setup);
	});

	await test.step("open the alert its first error raises", async () => {
		await server
			.getWorker<Env>()
			.getEnv()
			.then((env) =>
				env.ERROR_EVENTS.send({
					service: "checkout",
					environment: "production",
					method: "GET",
					route: "/orders/:id",
					status: 500,
					error: { name: "TypeError", message: "Order has no customer" },
					count: 1,
					timestamp: Math.floor(Date.now() / 1000),
				})
			);
		await page.goto("/admin/alerts");
		const alert = page.getByRole("link", { name: ALERT });
		// The queue holds the event for a moment, so reload until the alert is listed.
		await expect(async () => {
			await page.reload();
			expect(await alert.count()).toBe(1);
		}).toPass();
		await alert.click();
		await expect(page.getByRole("heading", { name: ALERT })).toBeVisible();
	});

	await test.step("acknowledge it", async () => {
		await press(page, "Acknowledge");
		const done = page.getByRole("status");
		await expect(done).toHaveText(`Acknowledged: ${ALERT}`);
		await done.getByRole("link").click();
		await expect(page.getByRole("heading", { level: 1, name: ALERT })).toBeVisible();
		await expect(page.getByRole("button", { name: "Acknowledge" })).toBeHidden();
	});

	await test.step("resolve it", async () => {
		await press(page, "Mark as resolved");
		await expect(page.getByRole("status")).toContainText(`Marked as resolved: ${ALERT}`);
	});

	await test.step("undo that, by keyboard", async () => {
		await page.getByRole("button", { name: "Undo" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toContainText("Undone.");
		await press(page, "Mark as resolved");
		await expect(page.getByRole("status")).toContainText(`Marked as resolved: ${ALERT}`);
	});

	await test.step("add, change and remove a group of alert settings, by keyboard", async () => {
		const enter = async (role: "link" | "button", name: string) => {
			await page.getByRole(role, { name }).focus();
			await page.keyboard.press("Enter");
		};
		await page.goto("/admin/apps");
		await page.getByRole("link", { name: "checkout" }).click();
		await enter("link", "Change alert settings");
		await enter("link", "Add a group");
		await page.getByLabel("Kind of error").focus();
		await page.keyboard.type("Jobs");
		await page.getByLabel("On the first error").focus();
		await page.keyboard.press("ArrowDown");
		await page.keyboard.press("Tab");
		await page.keyboard.press("ControlOrMeta+a");
		await page.keyboard.type("3");
		await page.getByLabel("By itself, after a quiet period").focus();
		await page.keyboard.press("Space");
		await enter("button", "Save settings");
		await expect(page.getByRole("status")).toContainText("Jobs: Alerts after 3 of the same error");
		await enter("link", "Change the settings for Jobs");
		await page.getByLabel("By itself, after a quiet period").focus();
		await page.keyboard.press("ArrowDown");
		await enter("button", "Save settings");
		await expect(page.getByRole("status")).toContainText("Ends only when someone resolves it.");
		await enter("link", "Change the settings for Jobs");
		await enter("button", "Remove this group");
		await expect(page.getByText("All errors get the same settings.")).toBeVisible();
	});

	await test.step("mute it for a day, then unmute it, by keyboard", async () => {
		// The link from the list ends in a #row- fragment. The jump to it takes the focus away from
		// anything focused before the page has finished loading.
		const enter = async () => {
			const loaded = page.waitForEvent("load");
			await page.keyboard.press("Enter");
			await loaded;
		};
		await page.goto("/admin/alerts?state=resolved");
		await page.getByRole("link", { name: ALERT }).focus();
		await enter();
		await page.getByLabel("How long").focus();
		await page.keyboard.type("1 day");
		await page.keyboard.press("Tab");
		await enter();
		await expect(page.getByRole("status")).toContainText(`Muted: ${ALERT}`);
		await page.getByRole("link", { name: "Muted 1" }).focus();
		await enter();
		await expect(
			page
				.getByText(/^Muted until \d/)
				.filter({ visible: true })
				.first()
		).toBeVisible();
		await page.getByRole("link", { name: ALERT }).focus();
		await enter();
		await page.getByRole("button", { name: "Unmute" }).focus();
		await enter();
		await expect(page.getByRole("status")).toContainText("Unmuted.");
	});

	await test.step("find it under Resolved", async () => {
		await page.goto("/admin/alerts");
		await expect(page.getByText("Nothing to review.")).toBeVisible();
		await page.getByRole("link", { name: "Resolved 1" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("link", { name: ALERT })).toBeVisible();
	});
});

test("changes an app and removes it, by keyboard", async ({ page, server }) => {
	await freshData(server);
	await connectApp(page);
	const setup = page.url().split("?")[0];
	const follow = async (name: string) => {
		await page.getByRole("link", { name, exact: true }).focus();
		await page.keyboard.press("Enter");
	};
	await page.locator("summary", { hasText: "Settings for this app" }).press("Enter");
	await follow("Change settings");
	await page.getByLabel("App name").fill("till");
	await page.getByLabel("Environments").fill("production, staging");
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status")).toHaveText("Settings saved.");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("till");

	await page.goto(setup);
	await page.locator("summary", { hasText: "Settings for this app" }).press("Enter");
	await expect(page.getByText("production, staging")).toBeVisible();
	await follow("Remove this app");
	await expect(page.getByRole("heading", { level: 1 })).toHaveText("Remove till?");
	await page.getByRole("button", { name: "Remove till" }).focus();
	await page.keyboard.press("Enter");
	await expect(page.getByRole("status")).toHaveText("App removed.");
	await expect(page.getByText("No apps are connected yet.")).toBeVisible();
});

test.describe("without JavaScript", () => {
	test.use({ javaScriptEnabled: false });
	test.beforeAll(({ server }) => freshData(server));

	test("adds a webhook by keyboard, tests it and removes it", async ({ page }) => {
		await connectApp(page);
		const app = page.url().split("?")[0];

		await page.getByRole("link", { name: "Add a webhook" }).click();
		await page.getByLabel("Name", { exact: true }).focus();
		await page.keyboard.type("PagerDuty");
		await page.keyboard.press("Tab");
		await page.keyboard.type(`${HOOKS}ok`);
		await page.keyboard.press("Enter");
		await expect(page.getByText(/^whsec_/)).toBeVisible();

		await page.goto(app);
		await expect(page.getByText("PagerDuty, hooks.example.net")).toBeVisible();
		await page.getByRole("button", { name: "Send a test to PagerDuty" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toHaveText("The test to PagerDuty was accepted.");

		await page.getByRole("button", { name: "Remove PagerDuty" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toHaveText("Webhook removed.");
		await expect(page.getByText("PagerDuty, hooks.example.net")).toHaveCount(0);
	});

	test("adds a public key by keyboard, after pasting the private one", async ({ page }) => {
		const { privateKey, publicKey } = generateKeyPairSync("ed25519", {
			privateKeyEncoding: { type: "pkcs8", format: "pem" },
			publicKeyEncoding: { type: "spki", format: "pem" },
		});
		await page.goto("/admin/apps/new");
		await page.getByLabel("App name").fill("node-api");
		await page.getByLabel("Any other JavaScript or TypeScript server").check();
		await press(page, "Connect app");
		const app = page.url().split("?")[0];
		const box = page.getByLabel("Public key", { exact: true });

		await box.fill(privateKey);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Enter");
		const problem = page.getByRole("group", { name: "There is a problem" });
		await expect(problem).toBeFocused();
		await expect(problem).toBeInViewport({ ratio: 1 });
		await expect(problem).toContainText("That's the private key.");
		await page.goto(page.url());
		expect(page.url().split("?")[0]).toBe(app);

		await box.fill(publicKey);
		await page.keyboard.press("Tab");
		await page.keyboard.press("Enter");
		const added = page.locator("#key-added");
		await expect(added).toContainText("Public key added.");
		await expect(added).toBeFocused();
		await expect(added).toBeInViewport({ ratio: 1 });
		await expect(page.getByText(/FLAREBELL_KEY_ID=[0-9a-f-]{36}/)).toBeInViewport();
	});

	test("makes a key for a tool by keyboard, uses it and revokes it", async ({ page }) => {
		await page.goto("/admin/apps");
		await page.getByRole("link", { name: "Keys for tools and agents" }).click();
		await page.getByRole("link", { name: "Make a key" }).click();
		await page.getByLabel("Name", { exact: true }).focus();
		await page.keyboard.type("Claude Code");
		await page.keyboard.press("Tab");
		await page.keyboard.press("Space");
		await page.keyboard.press("Enter");
		const key = await page.locator("pre").innerText();

		const probe = () =>
			page.request.get("/api/v1/probe", { headers: { Authorization: `Bearer ${key}` } });
		expect((await probe()).status()).toBe(404);

		await page.getByRole("link", { name: "Back to the keys" }).click();
		await page.getByRole("button", { name: "Revoke Claude Code" }).focus();
		await page.keyboard.press("Enter");
		await expect(page.getByRole("status")).toHaveText("Key revoked.");
		expect((await probe()).status()).toBe(401);
	});
});
