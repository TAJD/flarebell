// Reports a web page's errors to your own app's server, which passes them on to Flarebell.
// Set up: https://tajd.github.io/flarebell/send-browser/

export interface BrowserErrorOptions {
	/** Your own server's address for reports, such as "/errors". */
	to: string;
	/** The most reports one page load sends. */
	limit?: number | undefined;
}

// Together these stay within the 16 KB the server takes.
const NAME_MAX = 100;
const MESSAGE_MAX = 1000;
const STACK_MAX = 3500;
const PATH_MAX = 500;

// The scheme of the first frame with an address, in Chrome's form or in Firefox and Safari's.
// Tested one line at a time: across lines it backtracks, and a long stack would freeze the page.
const TOP_SCHEME = /^(?:\s*at (?:.*\()?|[^@]*@)([a-z-]+):\/\//;
const NOT_THE_APP = /extension$|^webkit-masked-url$/;

// The server removes secrets and personal data, and half a value no longer looks like one. So a
// long text is cut back to the last boundary.
function cut(text: string, max: number, boundary: string | RegExp): string {
	if (text.length <= max) return text;
	const head = text.slice(0, max);
	const parts = head.split(boundary);
	return head.slice(0, head.length - (parts[parts.length - 1] as string).length);
}

// A card number can hold spaces, so digits left at the end go too.
const cutMessage = (message: string) =>
	message.length <= MESSAGE_MAX
		? message
		: cut(message, MESSAGE_MAX, /\s/).replace(/[\d\s-]+$/, "");

export function reportBrowserErrors({ to, limit = 5 }: BrowserErrorOptions): void {
	const seen = new Set<string>();

	function report(thrown: unknown): void {
		try {
			if (seen.size >= limit) return;
			const error = thrown instanceof Error ? thrown : undefined;
			const name = error ? String(error.name) : "NonErrorThrown";
			const message = String(
				error ? error.message : typeof thrown === "string" ? thrown : JSON.stringify(thrown)
			);
			const stack = String(error?.stack ?? "");
			const top = stack.split("\n").find((line) => TOP_SCHEME.test(line));
			if (NOT_THE_APP.test(TOP_SCHEME.exec(top ?? "")?.[1] ?? "")) return;
			const key = JSON.stringify([name, message, stack]);
			if (seen.has(key)) return;
			seen.add(key);
			const short = cutMessage(message);
			fetch(to, {
				method: "POST",
				headers: { "Content-Type": "application/json" },
				body: JSON.stringify({
					name: name.slice(0, NAME_MAX),
					message: short,
					// Chrome's stack starts with the message, which must not push the frames out.
					stack: cut(
						stack.replace(message, () => short),
						STACK_MAX,
						"\n"
					),
					path: cut(location.pathname, PATH_MAX, "/"),
				}),
				keepalive: true,
				credentials: "omit",
			}).catch(() => {});
		} catch {}
	}

	try {
		addEventListener("error", (event) => {
			const { error, message } = event;
			// All a browser says about a script from another site that doesn't allow more.
			if (!error && message === "Script error.") return;
			report(error ?? message);
		});
		addEventListener("unhandledrejection", (event) => report(event.reason));
	} catch {}
}
