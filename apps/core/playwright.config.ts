import { defineConfig } from "@playwright/test";

export default defineConfig({
	testDir: "./test/browser",
	workers: 1,
	forbidOnly: Boolean(process.env.CI),
	reporter: "list",
	use: { trace: "retain-on-failure" },
	projects: [
		{ name: "390px", use: { viewport: { width: 390, height: 844 } } },
		{ name: "1280px", use: { viewport: { width: 1280, height: 800 } } },
	],
});
