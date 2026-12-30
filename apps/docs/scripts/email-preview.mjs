// Renders the "New" alert email with the example data used in the docs, as a page to
// screenshot for public/alert-email.png. Needs Node 22.18 or later, which can import .ts files:
//   node scripts/email-preview.mjs > dist/email-preview.html
// then open it 640px wide at 2x pixel density and screenshot the outer table.
import { readFileSync } from "node:fs";
import { renderAlert } from "../../core/src/notifier/render.ts";

const since = Date.UTC(2026, 0, 15, 9, 41) / 1000;

const { html } = renderAlert(
	{
		id: "example",
		transition: "open",
		at: since + 120,
		hourlyCap: 20,
		incident: {
			id: "example",
			orgId: "default",
			serviceId: "my-api",
			serviceName: "my-api",
			environment: "production",
			fingerprint: "example",
			title: "TypeError in GET /orders/:id",
			count: 5,
			since,
			firstSeenAt: since,
			lastSeenAt: since + 90,
			firstSeenVersion: { id: "0f4c9a1e-3b7d-4c52-9a1e-6d2f8b0c7e11", tag: "v1.2.3" },
			error: {
				name: "TypeError",
				message: "Cannot read properties of undefined (reading 'total')",
				stack: [
					"TypeError: Cannot read properties of undefined (reading 'total')",
					"    at calculateTotal (src/orders.ts:42:18)",
					"    at handler (src/orders.ts:17:9)",
				].join("\n"),
			},
		},
	},
	{ id: "example", name: "Shop team" },
	"https://flarebell.example.com"
);

const mark = readFileSync(new URL("../../core/public/mark.png", import.meta.url), "base64");
const page = html.replace(
	"https://flarebell.example.com/mark.png",
	`data:image/png;base64,${mark}`
);

process.stdout.write(
	`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Alert email</title><style>body{margin:0}</style></head><body>${page}</body></html>\n`
);
