import { Hono } from "hono";
import { html, raw } from "hono/html";
import type { Env } from "../env";
import { pageHeaders, shell } from "./layout";

export const notFoundPage = new Hono<{ Bindings: Env }>();

notFoundPage.use(...pageHeaders);

notFoundPage.get("*", (c) =>
	c.html(
		shell({
			title: "Page not found",
			button: false,
			css: raw(""),
			content: html`<p>There's nothing at this address.</p>
<p><a class="link" href="/admin/alerts">Go to the alerts</a></p>`,
		}),
		404
	)
);
