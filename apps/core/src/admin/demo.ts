// The public demo: the alert pages, read-only and open to anyone.

import type { Context, MiddlewareHandler } from "hono";
import { html, raw } from "hono/html";
import type { Env } from "../env";
import type { NotificationMessage } from "../incident-types";
import { renderAlert, type Team } from "../notifier/render";
import type { AdminEnv } from "./access";
import { shell } from "./layout";

export const isDemo = ({ PUBLIC_READ_ONLY }: Pick<Env, "PUBLIC_READ_ONLY">) =>
	PUBLIC_READ_ONLY === "true";

/** All that a visitor may run, so that a new operation is refused until it is added. */
export const DEMO_OPERATIONS = ["alert.list", "alert.read"];

const PAGES = /^\/(health|admin(\/alerts(\/[^/]+(\/emails\/[^/]+)?)?)?)?$/;

const ADDRESS = /[\w.+-]+@[a-z\d-]+(\.[a-z\d-]+)*\.[a-z]{2,}/gi;

const banner = html`<div class="wrap"><section class="notice" aria-label="Demo" style="margin:24px 0 0">
<p><strong>This is a demo.</strong> The apps, people and errors are made up. You can't change anything, and it sends no email.</p>
<p>A real Flarebell should send email, or nobody is told when something breaks. <a href="https://tajd.github.io/flarebell/deploy/">Deploy your own</a></p>
</section></div>`;

export const demoOnly: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
	if (!isDemo(c.env)) return next();
	if (c.req.method !== "GET" && c.req.method !== "HEAD") {
		return c.text("This is a read-only demo. Nothing can be changed.", 403);
	}
	if (PAGES.test(c.req.path)) await next();
	else c.res = await c.notFound();
	if (!c.res.headers.get("Content-Type")?.startsWith("text/html")) return;

	const page = (await c.res.text()).replace(ADDRESS, "a team member");
	const home = new URL(c.env.PUBLIC_URL);
	const shown = String(await banner);
	c.res = new HTMLRewriter()
		.on(
			'nav[aria-label="Main"] a:not([href="/admin/alerts"]), form[method="post"], #actions-note',
			{
				element: (part) => void part.remove(),
			}
		)
		.on("a[href]", {
			element(link) {
				const { origin, pathname } = new URL(link.getAttribute("href") as string, home);
				if (!link.removed && origin === home.origin && !PAGES.test(pathname)) {
					link.removeAndKeepContent();
				}
			},
		})
		.on("main", { element: (main) => void main.before(shown, { html: true }) })
		.transform(new Response(page, c.res));
};

export async function demoEmail(c: Context<AdminEnv>) {
	if (!isDemo(c.env)) return c.notFound();
	const stored = await c.env.SAMPLES.get(`demo/emails/${c.req.param("messageId")}.json`);
	if (!stored) return c.notFound();
	const { message, team } = await stored.json<{ message: NotificationMessage; team: Team }>();
	const email = renderAlert(message, team, c.env.PUBLIC_URL);
	return c.html(
		shell({
			title: "Alert email",
			active: "alerts",
			css: raw(""),
			content: html`<p><a class="link" href="/admin/alerts/${encodeURIComponent(message.incident.id)}">Back to the alert</a></p>
<p><strong>Subject:</strong> ${email.subject}</p>
${raw(email.html)}`,
		})
	);
}
