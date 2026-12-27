// `middleware/browser.ts` in a real page, on a made-up site.

import { readFileSync } from "node:fs";
import { expect, type Page, test } from "@playwright/test";
import ts from "typescript";

const SITE = "https://shop.example";
const SCRIPT = ts.transpileModule(
	readFileSync(`${import.meta.dirname}/../../../../middleware/browser.ts`, "utf8"),
	{ compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }
).outputText;

// The button shows whether the page still works.
const PAGE = `<!doctype html><title>Shop</title><button>0</button><script>
const button = document.querySelector("button");
button.onclick = () => (button.textContent = Number(button.textContent) + 1);
</script><script type="module">
import { reportBrowserErrors } from "/reporter.js";
reportBrowserErrors(OPTIONS);
window.ready = true;
</script>`;

interface Report {
	name: string;
	message: string;
	stack: string;
	path: string;
}

async function open(page: Page, { server = "up", options = `{ to: "/errors" }`, setup = "" } = {}) {
	const reports: Report[] = [];
	const thrown: string[] = [];
	page.on("pageerror", (error) => thrown.push(error.message));
	await page.route(`${SITE}/**`, async (route) => {
		const { pathname } = new URL(route.request().url());
		if (pathname === "/errors") {
			reports.push(route.request().postDataJSON());
			return server === "down" ? route.abort() : route.fulfill({ status: Number(server) || 204 });
		}
		return pathname === "/reporter.js"
			? route.fulfill({ contentType: "text/javascript", body: SCRIPT })
			: route.fulfill({
					contentType: "text/html",
					body: PAGE.replace("OPTIONS", options).replace("<title>", `${setup}<title>`),
				});
	});
	await page.goto(`${SITE}/products/red-rug?email=ada%40example.com#top`);
	await page.waitForFunction("window.ready");
	return { reports, thrown };
}

/** Runs code as the page's own, so that what it throws is uncaught. */
const inPage = (page: Page, code: string) => page.addScriptTag({ content: code });

const throwError = (page: Page, message: string) =>
	inPage(page, `setTimeout(() => { throw new TypeError(${JSON.stringify(message)}) })`);

async function stillWorks(page: Page) {
	await page.getByRole("button").click();
	await expect(page.getByRole("button")).toHaveText("1");
}

/** Sends one more error that must arrive, so everything sent before it has arrived too. */
async function last(page: Page, reports: Report[]) {
	await throwError(page, "the last one");
	await expect.poll(() => reports.at(-1)?.message).toBe("the last one");
}

test("reports an uncaught error with the path and no query string", async ({ page }) => {
	const { reports } = await open(page);
	await throwError(page, "no basket");
	await expect.poll(() => reports.length).toBe(1);
	expect(reports[0]).toEqual({
		name: "TypeError",
		message: "no basket",
		stack: expect.stringContaining("at "),
		path: "/products/red-rug",
	});
	await stillWorks(page);
});

test("reports an unhandled rejection, whatever it rejects with", async ({ page }) => {
	const { reports } = await open(page);
	await inPage(page, `Promise.reject(new RangeError("too many rugs"))`);
	await inPage(page, `Promise.reject({ code: 7 })`);
	await expect.poll(() => reports.length).toBe(2);
	expect(reports.map(({ name, message }) => [name, message])).toEqual([
		["RangeError", "too many rugs"],
		["NonErrorThrown", '{"code":7}'],
	]);
	await stillWorks(page);
});

test("sends each error once, and 5 for each page load", async ({ page }) => {
	const { reports } = await open(page);
	const fail = `function fail(n) { throw new Error("failure " + n) }`;
	await inPage(
		page,
		`${fail}; for (const n of [1, 1, 1, 2, 3, 4, 5, 6, 7]) setTimeout(fail, 0, n)`
	);
	await expect.poll(() => reports.length).toBe(5);
	// The timers above ran in turn, and this one runs after them all.
	await page.evaluate(() => new Promise((done) => setTimeout(done)));
	await stillWorks(page);
	expect(reports.map(({ message }) => message)).toEqual([1, 2, 3, 4, 5].map((n) => `failure ${n}`));
});

test("keeps to the limit it is given", async ({ page }) => {
	const { reports } = await open(page, { options: `{ to: "/errors", limit: 1 }` });
	await throwError(page, "first");
	await throwError(page, "second");
	await stillWorks(page);
	expect(reports.map(({ message }) => message)).toEqual(["first"]);
});

for (const server of ["down", "500"]) {
	test(`leaves the page alone when the server is ${server}`, async ({ page }) => {
		const { reports, thrown } = await open(page, { server });
		await throwError(page, "no basket");
		await expect.poll(() => reports.length).toBe(1);
		await stillWorks(page);
		await last(page, reports);
		// Nothing about the failed report itself: not thrown, and not sent.
		expect(thrown).toEqual(["no basket", "the last one"]);
		expect(reports).toHaveLength(2);
	});
}

for (const [fault, setup] of [
	["missing", "delete window.fetch"],
	["throwing", "window.fetch = () => { throw new Error('blocked') }"],
	["rejecting", "window.fetch = () => Promise.reject(new Error('blocked'))"],
	["returning nothing", "window.fetch = () => {}"],
]) {
	test(`leaves the page alone when fetch is ${fault}`, async ({ page }) => {
		const { thrown } = await open(page, { setup: `<script>${setup}</script>` });
		await throwError(page, "no basket");
		await stillWorks(page);
		expect(thrown).toEqual(["no basket"]);
	});
}

test("leaves out browser extensions and errors the browser won't describe", async ({ page }) => {
	const { reports } = await open(page);
	await inPage(
		page,
		`dispatchEvent(new ErrorEvent("error", { message: "Script error." }));
		for (const address of ["chrome-extension://abc/a.js", "webkit-masked-url://hidden/"]) {
			const error = new Error("not ours");
			error.stack = "Error: not ours\\n    at run (" + address + ":1:2)";
			Promise.reject(error);
		}`
	);
	await last(page, reports);
	expect(reports).toHaveLength(1);
});

test("cuts long text on a boundary, and keeps the frames", async ({ page }) => {
	const { reports } = await open(page);
	const long = `${"word ".repeat(198)}4111 1111 1111 1111 ${"more ".repeat(900)}`;
	await throwError(page, long);
	await expect.poll(() => reports.length).toBe(1);
	const [{ message, stack }] = reports;
	expect(message).toBe("word ".repeat(198).trimEnd());
	expect(stack).toMatch(/^TypeError: (word )+word\n {4}at /);
	expect(stack).not.toContain("4111");
});

test("is quick with a stack made to be slow", async ({ page }) => {
	const { reports } = await open(page);
	await inPage(
		page,
		`setTimeout(() => {
			const error = new Error("slow");
			error.stack = "\\n".repeat(12000) + " ".repeat(12000);
			throw error;
		})`
	);
	await last(page, reports);
});
