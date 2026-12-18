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
								ERROR_EVENTS: { name: "recorder", entrypoint: "ErrorEvents" },
								NOTIFICATIONS: { name: "recorder", entrypoint: "Notifications" },
								EMAIL: { name: "recorder", entrypoint: "Email" },
							},
							workers: [recorder],
						},
					}),
				],
				test: {
					name: "workers",
					include: ["test/**/*.test.ts"],
					exclude: [...configDefaults.exclude, "test/**/*.node.test.ts"],
					setupFiles: ["./test/setup.ts"],
					testTimeout: 30_000,
					hookTimeout: 30_000,
				},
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
		},
	},
});
