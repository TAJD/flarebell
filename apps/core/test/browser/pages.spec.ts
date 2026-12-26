import { AxeBuilder } from "@axe-core/playwright";
import type { Page, Response } from "@playwright/test";
import { expect, freshData, press, test } from "./fixtures";
import { ALERTS, seed, VERIFY } from "./seed";

const MAX_BYTES = 24_000;
const AXE_TAGS = ["wcag2a", "wcag2aa", "wcag21a", "wcag21aa", "wcag22aa"];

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
			expect(html).not.toContain("<script");
			expect(Buffer.byteLength(html)).toBeLessThan(MAX_BYTES);
			const overflow = await page.evaluate("document.documentElement.scrollWidth - innerWidth");
			expect(overflow, "scrolls sideways").toBeLessThanOrEqual(0);

			for (const colorScheme of ["light", "dark"] as const) {
				await page.emulateMedia({ colorScheme });
				const { violations } = await new AxeBuilder({ page }).withTags(AXE_TAGS).analyze();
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

	scan([
		{ name: "alert list", open: at("/admin/alerts"), see: ALERTS.regressed },
		{ name: "acknowledged alerts", open: at("/admin/alerts?state=acked"), see: ALERTS.acked },
		{ name: "resolved alerts", open: at("/admin/alerts?state=resolved"), see: /Resolved by a-/ },
		{
			name: "nothing to review for an app",
			open: at("/admin/alerts?service=quiet-app"),
			see: "Nothing to review for quiet-app.",
		},
		{ name: "open alert", open: at("/admin/alerts/open"), see: "Waiting to be sent" },
		{ name: "regressed alert", open: at("/admin/alerts/regressed"), see: "Nobody was emailed:" },
		{
			name: "acknowledged alert",
			open: at("/admin/alerts/acked?notice=acked"),
			see: "Emails aren't sent for staging",
		},
		{
			name: "resolved alert",
			open: at("/admin/alerts/resolved?notice=resolved"),
			see: "Marked as resolved.",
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
		{ name: "app nobody hears from", open: at("/admin/apps/my-shop"), see: "Nobody gets alerts" },
		{ name: "outside app without a key", open: at("/admin/apps/outside-new"), see: "Public key" },
		{ name: "outside app with two keys", open: at("/admin/apps/outside-full"), see: "two keys" },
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
		{ name: "app not found", open: at("/admin/apps/gone"), see: "doesn't exist", status: 404 },
		{
			name: "confirm an address",
			open: at(`/verify/${VERIFY.pending}`),
			see: "Get error alerts by email?",
		},
		{ name: "address confirmed", open: at(`/verify/${VERIFY.confirmed}`), see: "You're confirmed" },
	]);
});
