import type { Page, Response } from "@playwright/test";
import axe, { type AxeResults } from "axe-core";
import { expect, press, test } from "./fixtures";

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

export const at = (path: string) => (page: Page) => page.goto(path);

export const submit = (path: string, button: string, fill?: (page: Page) => Promise<void>) => {
	return async (page: Page) => {
		await page.goto(path);
		await fill?.(page);
		return press(page, button);
	};
};

/** Opens each page at both widths and checks its size, its layout and its accessibility. */
export function scan(cases: Case[]) {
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
