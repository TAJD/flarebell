import { Hono } from "hono";
import { html } from "hono/html";
import { secureHeaders } from "hono/secure-headers";
import type { Env } from "../env";
import { NotFoundError } from "../services/errors";
import { confirmMember, findInvitation } from "../services/members";

export const verify = new Hono<{ Bindings: Env }>();

type Content = ReturnType<typeof html>;

const page = (title: string, content: Content) => html`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title} · Flarebell</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --ink: #43271c; --head: #c4122f; --accent: #c4122f; --on-accent: #fff; }
@media (prefers-color-scheme: dark) { :root { --bg: #2a1811; --ink: #f4e9dc; --head: #f4d320; --accent: #f4d320; --on-accent: #2a1811; } }
body { background: var(--bg); color: var(--ink); font: 1.0625rem/1.5 Arial, sans-serif; margin: 0 auto; max-width: 30rem; padding: 12vh 1.25rem 2rem; overflow-wrap: anywhere; }
h1 { color: var(--head); font-family: "Arial Black", Arial, sans-serif; font-weight: 900; font-size: 1.5rem; line-height: 1.25; text-wrap: balance; }
button { font: inherit; font-weight: 700; min-height: 3rem; padding: 0 1.5rem; border: 0; border-radius: 0; background: var(--accent); color: var(--on-accent); cursor: pointer; }
button:focus-visible { outline: 3px solid var(--ink); outline-offset: 3px; }
@media (max-width: 30rem) { button { width: 100%; } }
</style>
</head>
<body>
<main>
<h1>${title}</h1>
${content}
</main>
</body>
</html>`;

const confirmed = (email: string, team: string) =>
	page(
		"You're confirmed",
		html`<p>${email} now receives error alerts for <strong>${team}</strong>. You can close this page.</p>`
	);

verify.use(
	secureHeaders({
		contentSecurityPolicy: {
			defaultSrc: ["'none'"],
			styleSrc: ["'unsafe-inline'"],
			formAction: ["'self'"],
			frameAncestors: ["'none'"],
			baseUri: ["'none'"],
		},
		referrerPolicy: "same-origin",
	}),
	async (c, next) => {
		await next();
		c.header("Cache-Control", "no-store");
	}
);

verify.onError((err, c) => {
	if (!(err instanceof NotFoundError)) throw err;
	return c.html(
		page(
			"This link no longer works",
			html`<p>It has expired or been replaced. Ask whoever runs Flarebell to send you a new one.</p>`
		),
		404
	);
});

verify.get("/:token", async (c) => {
	const { email, team, verified_at } = await findInvitation(c.env, c.req.param("token"));
	if (verified_at !== null) return c.html(confirmed(email, team));
	return c.html(
		page(
			"Get error alerts by email?",
			html`<p>Flarebell will email <strong>${email}</strong> when a service owned by <strong>${team}</strong> starts failing.</p>
<form method="post"><button type="submit">Confirm my address</button></form>`
		)
	);
});

verify.post("/:token", async (c) => {
	const { email, team } = await confirmMember(c.env, c.req.param("token"));
	return c.html(confirmed(email, team));
});
