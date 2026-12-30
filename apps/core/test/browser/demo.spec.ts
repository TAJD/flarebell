import { demoData } from "../../../../scripts/release-assets/demo-data.mjs";
import type { Env } from "../../src/env";
import { expect, freshData, test } from "./fixtures";
import { at, scan } from "./scan";

test.use({ demo: true, extraHTTPHeaders: {} });

test.beforeAll(async ({ server }) => {
	await freshData(server);
	const { DB, SAMPLES } = await server.getWorker<Env>().getEnv();
	const { sql, objects } = demoData(Math.floor(Date.now() / 1000));
	await DB.batch(sql.map((statement) => DB.prepare(statement)));
	for (const [key, value] of Object.entries(objects)) await SAMPLES.put(key, JSON.stringify(value));
});

scan([
	{ name: "demo alert list", open: at("/admin/alerts"), see: "This is a demo." },
	{ name: "demo open alert", open: at("/admin/alerts/demo-orders"), see: "Failing now." },
	{ name: "demo reopened alert", open: at("/admin/alerts/demo-invoices"), see: "Failing again" },
	{ name: "demo acknowledged alert", open: at("/admin/alerts/demo-reminders"), see: "Note by" },
	{ name: "demo resolved alerts", open: at("/admin/alerts?state=resolved"), see: "TimeoutError" },
	{
		name: "demo email",
		open: at("/admin/alerts/demo-orders/emails/demo-orders-open"),
		see: "See the alert",
	},
	{
		name: "demo resolved email",
		open: at("/admin/alerts/demo-search/emails/demo-search-resolved"),
		see: "Resolved in demo-shop",
	},
	{
		name: "page that isn't in the demo",
		open: at("/admin/apps"),
		see: "nothing at this address",
		status: 404,
	},
]);

test("a visitor can open every tab, and the menu has only the alerts", async ({ page }) => {
	await page.goto("/admin/alerts");
	await expect(page.getByRole("navigation", { name: "Main" }).getByRole("link")).toHaveCount(1);
	await page.getByRole("link", { name: /^Acknowledged/ }).click();
	await expect(page.locator(".row")).toHaveCount(1);
	await page.getByRole("link", { name: /^Resolved/ }).click();
	await expect(page.locator(".row")).toHaveCount(2);
});

test("a visitor finds an alert's email with the keyboard, and a way back", async ({ page }) => {
	await page.goto("/admin/alerts/demo-orders");
	await page.getByRole("link", { name: /^New, \d/ }).focus();
	await page.keyboard.press("Enter");
	await expect(page.getByText("Subject: demo-shop (TypeScript): TypeError")).toBeVisible();
	await page.getByRole("link", { name: "Back to the alert" }).focus();
	await page.keyboard.press("Enter");
	await expect(page).toHaveURL(/\/admin\/alerts\/demo-orders$/);
});
