import starlight from "@astrojs/starlight";
import { defineConfig } from "astro/config";
import starlightLinksValidator from "starlight-links-validator";
import { BASE, DESCRIPTION, REPO_URL, SITE_ORIGIN, SITE_URL } from "./src/site.mjs";

const OG_IMAGE = `${SITE_URL}og-image.png`;
const OG_IMAGE_ALT =
	"Flarebell: error alerts you host yourself, on your own Cloudflare account. Open source, Workers Free plan, your data stays in your account.";

export default defineConfig({
	site: SITE_ORIGIN,
	base: BASE,
	integrations: [
		starlight({
			title: "Flarebell",
			description: DESCRIPTION,
			favicon: "/favicon.svg",
			logo: { src: "./public/favicon.svg", alt: "" },
			customCss: ["./src/styles/flarebell.css", "./src/styles/home.css"],
			expressiveCode: {
				defaultProps: { frame: "none" },
				styleOverrides: {
					borderColor: "var(--fb-line)",
					borderWidth: "2px",
				},
			},
			social: [{ icon: "github", label: "GitHub", href: REPO_URL }],
			head: [
				{
					tag: "link",
					attrs: {
						rel: "preload",
						href: `${BASE}/fonts/gabarito-latin-wght-normal.woff2`,
						as: "font",
						type: "font/woff2",
						crossorigin: "anonymous",
					},
				},
				{ tag: "meta", attrs: { property: "og:image", content: OG_IMAGE } },
				{ tag: "meta", attrs: { property: "og:image:width", content: "1200" } },
				{ tag: "meta", attrs: { property: "og:image:height", content: "630" } },
				{ tag: "meta", attrs: { property: "og:image:alt", content: OG_IMAGE_ALT } },
				{ tag: "meta", attrs: { name: "twitter:image", content: OG_IMAGE } },
				{ tag: "meta", attrs: { name: "twitter:image:alt", content: OG_IMAGE_ALT } },
				{
					tag: "script",
					content:
						"const focusable = () => document.querySelectorAll('pre, table').forEach((el) => { if (el.scrollWidth > el.clientWidth) el.tabIndex = 0; else el.removeAttribute('tabindex'); }); addEventListener('DOMContentLoaded', focusable); addEventListener('resize', focusable);",
				},
			],
			plugins: [starlightLinksValidator()],
			sidebar: [
				{
					label: "Start here",
					items: [
						{ label: "Overview", link: "/" },
						{ slug: "why" },
						{ slug: "deploy" },
						{ slug: "connect" },
						{ slug: "team-access" },
						{ slug: "languages" },
						{ slug: "upgrade-notes" },
					],
				},
				{
					label: "Send errors",
					items: [
						{ slug: "send-hono" },
						{ slug: "send-typescript" },
						{ slug: "send-browser" },
						{ slug: "send-other" },
						{ slug: "personal-data" },
					],
				},
				{
					label: "Use Flarebell",
					items: [
						{ slug: "alerts" },
						{ slug: "emails" },
						{ slug: "alert-settings" },
						{ slug: "webhooks" },
						{ slug: "agents" },
						{ slug: "send-to-agent" },
						{ slug: "agent-safety" },
					],
				},
				{
					label: "Reference",
					items: [{ slug: "admin-api" }, { slug: "troubleshooting" }],
				},
			],
		}),
	],
});
