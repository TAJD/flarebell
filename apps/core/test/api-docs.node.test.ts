// The API reference in the docs is written from the operations and the formatter. After changing
// either, `vitest -u` rewrites it.

import { readFileSync } from "node:fs";
import { expect, it } from "vitest";
import { z } from "zod";
import { ApiListQuery, alertOperations } from "../src/admin/operations";
import { alertAnswer, listAnswer } from "../src/api/format";
import { toolName } from "../src/api/mcp";
import type { Env } from "../src/env";
import { UNTIL_UNMUTED } from "../src/lifecycle";
import { KEY_ACTIONS } from "../src/services/api-keys";

const PAGE = `${import.meta.dirname}/../../docs/src/content/docs/agents.md`;
const START = "<!-- api:start -->";
const END = "<!-- api:end -->";

const env = { PUBLIC_URL: "https://flarebell.example.com" } as Env;
const AT = Date.parse("2027-01-05T09:30:00Z") / 1000;
const ID = "8f14e45f-ceea-467a-9b8e-5f0d2b6c1a11";

const alert = {
	title: "TypeError in GET /orders/:id",
	state: "acked" as const,
	kind: "request" as const,
	app: { id: "3c59dc04", name: "shop" },
	environment: "production",
	fingerprint: "a87ff679a2f3e71d",
	count: 5,
	openedAt: AT,
	firstSeenAt: AT - 108,
	lastSeenAt: AT,
	firstSeenVersion: { id: "4a1c", tag: "v1.4.0" },
	error: { name: "TypeError", message: "Cannot read properties of undefined (reading 'total')" },
};

const oneAlert = () =>
	alertAnswer(
		{
			id: ID,
			share_messages: 1,
			notes: [{ actor: "key:fixer", at: AT + 60, body: "The order has no lines. Fixing it." }],
			current: {
				asSent: alert,
				mutedUntil: null,
				ackedBy: "key:fixer",
				stack: `TypeError: ${alert.error.message}\n    at total (src/orders.ts:42:18)\n    at handle (src/index.ts:7:3)`,
			},
		} as unknown as Parameters<typeof alertAnswer>[0],
		env
	);

const oneList = () =>
	listAnswer(
		{
			counts: { review: 0, acked: 1, resolved: 0, muted: 0 },
			rows: [
				{
					id: ID,
					title: alert.title,
					state: alert.state,
					error_kind: alert.kind,
					service_id: alert.app.id,
					service: alert.app.name,
					environment: alert.environment,
					app_fingerprint: alert.fingerprint,
					count: alert.count,
					opened_at: alert.openedAt,
					first_seen_at: alert.firstSeenAt,
					last_seen_at: alert.lastSeenAt,
					first_seen_version: alert.firstSeenVersion.id,
					version_tag: alert.firstSeenVersion.tag,
					new_in_version: null,
					error_name: alert.error.name,
					error_message: alert.error.message,
					share_messages: 0,
					muted_until: null,
					acked_by: "key:fixer",
				},
			],
		} as unknown as Parameters<typeof listAnswer>[0],
		"acked",
		env
	);

interface Field {
	type?: string;
	enum?: string[];
	default?: string;
	minLength?: number;
	maxLength?: number;
	description?: string;
}

function inputs(schema: z.ZodType) {
	const { properties = {}, required = [] } = z.toJSONSchema(schema, { io: "input" }) as {
		properties?: Record<string, Field>;
		required?: string[];
	};
	return Object.entries(properties)
		.filter(([name]) => name !== "alertId")
		.map(([name, field]) => {
			const values =
				field.enum?.map((value) => `\`${value}\``).join(", ") ??
				`${field.type}${field.maxLength ? `, ${field.minLength} to ${field.maxLength} characters` : ""}`;
			const needed = required.includes(name)
				? "Yes"
				: field.default
					? `No, \`${field.default}\``
					: "No";
			const about = field.description ? `. ${field.description}` : "";
			return `| \`${name}\` | ${values}${about} | ${needed} |`;
		});
}

function needs(operation: string) {
	const action = KEY_ACTIONS.find((a) => (a.operations as readonly string[]).includes(operation));
	return action ? `**${action.label}**` : "any key";
}

function route(operation: (typeof alertOperations)[keyof typeof alertOperations]) {
	const { api, name, input } = operation;
	if (!api) return "";
	const fields = inputs(name === "alert.list" ? ApiListQuery : input);
	const where = api.method === "GET" ? "Query" : "Body (JSON)";
	return [
		`### \`${api.method} /api/v1${api.path}\``,
		`${api.summary}. Needs: ${needs(name)}. MCP tool: \`${toolName(name)}\`.`,
		fields.length
			? [`| ${where} | Values | Required |`, "| --- | --- | --- |", ...fields].join("\n")
			: "",
	]
		.filter(Boolean)
		.join("\n\n");
}

const example = (value: unknown) => `\`\`\`json\n${JSON.stringify(value, null, 2)}\n\`\`\``;

function reference() {
	return [
		...Object.values(alertOperations).map(route),
		"### A list of alerts",
		"The answer to `GET /api/v1/alerts?status=acknowledged`, for an app that doesn't share its error messages:",
		example(oneList()),
		"### One alert",
		"The answer to reading an alert, and to each change, for an app that does:",
		example(oneAlert()),
		`\`acknowledged_by\` is \`null\`, \`{"kind": "person"}\` or a key with its name. \`muted_until\` is \`${new Date(UNTIL_UNMUTED * 1000).toISOString()}\` for an alert muted until someone unmutes it.`,
	]
		.filter(Boolean)
		.join("\n\n");
}

it("has the API reference that the code gives", async () => {
	const page = readFileSync(PAGE, "utf8").replaceAll("\r\n", "\n");
	const [before] = page.split(START);
	const after = page.slice(page.indexOf(END) + END.length);

	await expect(`${before}${START}\n\n${reference()}\n\n${END}${after}`).toMatchFileSnapshot(PAGE);
});

it("shows no key or token written into an .mcp.json", () => {
	const page = readFileSync(PAGE, "utf8").replaceAll("\r\n", "\n");
	const files = [...page.matchAll(/```json\n(\{\s*"mcpServers"[\s\S]*?)\n```/g)];

	expect(files).toHaveLength(2);
	for (const [, file] of files) {
		const { type, url, headers } = JSON.parse(file).mcpServers.flarebell;
		expect([type, url]).toEqual(["http", "https://flarebell.example.com/api/mcp"]);
		for (const value of Object.values(headers)) {
			expect(value).toMatch(/^(Bearer )?\$\{[A-Z_]+\}$/);
		}
	}
});
