import { defineConfig } from "@playwright/test";

// Set by the global setup, so the workers see it when they read this file.
const wsEndpoint = process.env.BROWSER_WS;

export default defineConfig({
	testDir: "./test/browser",
	workers: 1,
	forbidOnly: Boolean(process.env.CI),
	reporter: "list",
	globalSetup: "./test/browser/shared-browser.ts",
	use: {
		trace: "retain-on-failure",
		connectOptions: wsEndpoint ? { wsEndpoint } : undefined,
	},
	projects: [
		{ name: "390px", use: { viewport: { width: 390, height: 844 } } },
		{ name: "1280px", use: { viewport: { width: 1280, height: 800 } } },
	],
});
