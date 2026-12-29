// Renders the dashboard's alert list with example data, as a page to screenshot for
// public/dashboard-light.png and public/dashboard-dark.png. From apps/docs, after a build:
//   pnpm dlx esbuild scripts/dashboard-preview.mjs --bundle --platform=node --format=esm --outfile=dist/preview.mjs
//   node dist/preview.mjs > dist/dashboard-preview.html
// then open it 1100x690 at 2x pixel density and screenshot the viewport in each colour scheme.
import { renderAlerts } from "../../core/src/admin/alerts.ts";

const at = (hour, minute) => Date.UTC(2026, 0, 15, hour, minute) / 1000;

const alert = (id, title, message, service, state, count, first, last, emails) => ({
	id,
	title,
	error_message: message,
	resolve_after_min: 30,
	service,
	service_id: service,
	environment: "production",
	state,
	count,
	first_seen_at: first,
	last_seen_at: last,
	emails,
	muted_until: null,
	sends: true,
	confirmed: 1,
});

const open = [
	alert(
		"1",
		"TypeError in GET /orders/:id",
		"Cannot read properties of undefined (reading 'total')",
		"my-api",
		"open",
		5,
		at(9, 41),
		at(9, 43),
		1
	),
	alert("2", "500 from POST /checkout", null, "my-shop", "regressed", 12, at(8, 2), at(9, 30), 3),
	alert(
		"3",
		"TimeoutError in GET /search",
		"The search index did not answer in 5000 ms",
		"my-api",
		"open",
		48,
		at(6, 15),
		at(9, 12),
		2
	),
];

const detail = {
	...open[0],
	first_seen_version: "v1.2.3",
	fingerprint: "3f9c2a7b8d1e4f60",
	sample: {
		error: {
			name: "TypeError",
			message: "Cannot read properties of undefined (reading 'total')",
			stack:
				"TypeError: Cannot read properties of undefined (reading 'total')\n    at calculateTotal (src/orders.ts:42:18)\n    at handler (src/orders.ts:17:9)",
		},
	},
	emails: [
		{
			transition: "open",
			sent_at: at(9, 43),
			recipient: "you@example.com",
			status: "sent",
			error: null,
			summary_id: null,
			missed_since: null,
		},
	],
	activity: [],
	moments: [],
	notes: [],
	deliveries: [],
	failingWebhooks: [],
};

const page = await renderAlerts({
	filters: { tab: "review", service: null },
	services: [
		{ id: "my-api", name: "my-api" },
		{ id: "my-shop", name: "my-shop" },
	],
	list: { rows: open, counts: { review: open.length, acked: 1, resolved: 4, muted: 1 } },
	detail,
	prompt: "Investigate this error.",
	view: "list",
	now: at(9, 45),
});

process.stdout.write(
	String(page)
		.replaceAll('"/fonts/', '"fonts/')
		.replaceAll('"/favicon.svg', '"favicon.svg')
		.replace("</head>", "<style>html { overflow: hidden; }</style></head>")
);
