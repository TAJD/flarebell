import { readFileSync } from "node:fs";
import { cloudflareTest } from "@cloudflare/vitest-plugin";
import { configDefaults, defineConfig } from "vitest/config";

function testTomlVars(): Record<string, string> {
	const toml = readFileSync(`${import.meta.dirname}/wrangler.test.toml`, "utf8");
	const section = toml.split(/^\[/m).find((s) => s.startsWith("vars]")) ?? "";
	return Object.fromEntries(
		[...section.matchAll(/^\s*([A-Za-z0-9_]+)\s*=\s*"(.*)"\s*$/gm)].map((m) => [m[1], m[2]])
	);
}

const recorder = {
	name: "recorder",
	modules: true,
	compatibilityDate: "2026-12-01",
	scriptPath: "./test/fixtures/recorder.js",
};

const recorded = (entrypoint: string) => ({ name: "recorder", entrypoint });

const workerTest = {
	setupFiles: ["./test/setup.ts"],
	testTimeout: 30_000,
	hookTimeout: 30_000,
};

const E2E = "test/e2e.test.ts";

export default defineConfig({
	test: {
		projects: [
			{
				plugins: [
					cloudflareTest({
						wrangler: { configPath: "./wrangler.test.toml" },
						miniflare: {
							bindings: testTomlVars(),
							serviceBindings: {
								ERROR_EVENTS: recorded("ErrorEvents"),
								NOTIFICATIONS: recorded("Notifications"),
								EMAIL: recorded("Email"),
							},
							workers: [recorder],
						},
					}),
				],
				test: {
					...workerTest,
					name: "workers",
					include: ["test/**/*.test.ts"],
					exclude: [...configDefaults.exclude, "test/**/*.node.test.ts", E2E],
				},
			},
			{
				plugins: [
					cloudflareTest({
						wrangler: { configPath: "./wrangler.test.toml" },
						miniflare: {
							bindings: testTomlVars(),
							serviceBindings: { EMAIL: recorded("Email") },
							queueProducers: { ERROR_EVENTS: "error-events", NOTIFICATIONS: "notifications" },
							queueConsumers: {
								"error-events": { maxBatchSize: 100, maxBatchTimeout: 0.05 },
								notifications: { maxBatchSize: 10, maxBatchTimeout: 0.05 },
							},
							workers: [recorder],
						},
					}),
				],
				test: { ...workerTest, name: "e2e", include: [E2E] },
			},
			{
				test: {
					name: "node",
					environment: "node",
					include: ["test/**/*.node.test.ts"],
				},
			},
		],
		coverage: {
			provider: "istanbul",
			reporter: ["text", "html", "json-summary"],
			include: ["src/**/*.ts"],
			thresholds: {
				statements: 98,
				branches: 95,
				functions: 98,
				lines: 99,
			},
		},
	},
});
