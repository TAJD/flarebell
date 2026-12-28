import { chromium, type FullConfig } from "@playwright/test";

// One browser for the run: on Windows, closing one can take 30 s or more, and a worker that
// launched its own closes it between test files.
export default async function sharedBrowser(config: FullConfig) {
	const server = await chromium.launchServer({ headless: config.projects[0]?.use.headless });
	process.env.BROWSER_WS = server.wsEndpoint();
	return () => server.close();
}
