// The dashboard's only script. The page's security policy allows it by its hash and no other, so
// text from an app still can't run anything.

import { html, raw } from "hono/html";
import type { Content } from "./layout";

const SCRIPT = `for (const button of document.querySelectorAll("[data-copy]")) {
	button.hidden = false;
	button.onclick = async () => {
		const from = document.getElementById(button.dataset.copy);
		const said = document.getElementById("copied");
		said.textContent = "";
		try {
			await navigator.clipboard.writeText(from.value ?? from.innerText);
			said.textContent = button.dataset.done;
		} catch {
			said.textContent = "Your browser didn't allow it. Select the text and copy it.";
		}
	};
}`;

/** A test checks that this is the script's hash. */
export const COPY_SCRIPT_HASH = "'sha256-FHcahqE9ay1aOQQpGgaPJl468sUDBRPIgTDKJKMwe7A='";

export const copyScript = raw(`<script>${SCRIPT}</script>`);

/** Hidden until the script runs, as it does nothing without it. */
export const copyButton = (id: string, label: string, done: string): Content =>
	html`<button class="ctl" type="button" data-copy="${id}" data-done="${done}" hidden>${label}</button>`;
