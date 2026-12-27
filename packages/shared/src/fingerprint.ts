import type { ErrorEvent } from "./event";
import { normalize, routeTemplate } from "./normalize";

export function topFrame(stack: string | undefined): string {
	const frame = stack?.match(/^\s+at (.+)$/m)?.[1] ?? "";
	return frame.replace(/(?::\d+){1,2}(?=\)?$)/, "").trim();
}

// A browser's stack holds the site's address and the bundle's name, so only the function is kept.
function functionName(stack = ""): string {
	const chrome = /^\s+at (.*)$/m.exec(stack)?.[1];
	const full =
		chrome === undefined
			? /^([^@\n]*)@(?:(?:blob:)?[a-z][a-z\d+.-]*:\/\/|\[native code\])/im.exec(stack)?.[1]
			: /^(?:(?:async|new) )*(.*?)(?: \[as [^\]]*\])? \(/.exec(chrome)?.[1];
	// Firefox writes "async*name", and "outer/<" for a function with no name inside "outer".
	const name =
		full
			?.replace(/^.*\*/, "")
			.replace(/(?:\/<|<)+$/, "")
			.split(/[./]/)
			.pop() ?? "";
	// Minifiers make names of up to three characters, which change with each release.
	return name.length > 3 && !name.startsWith("<") ? name : "";
}

const ADDRESS = /\b(?:blob:)?[a-z][a-z\d+.-]*:\/\/[^\s"'`)]+/gi;
const PROPERTY = /(?:\((?:reading|setting) '|can't access property ")([^'"]*)/;
// Firefox goes on to name the expression, in the minifier's words.
const EXPRESSION = /^(can't access property "[^"]*"), .+ is (null|undefined)$/;

function browserParts({ service, error }: Pick<ErrorEvent, "service" | "error">) {
	const message = error?.message.replace(EXPRESSION, "$1, $2").replace(ADDRESS, "<url>") ?? "";
	// normalize() would hide the property, which tells most "undefined" bugs apart.
	const property = PROPERTY.exec(message)?.[1] ?? "";
	return [2, service, error?.name, normalize(message), property, functionName(error?.stack)];
}

export async function fingerprint(
	event: Pick<ErrorEvent, "service" | "method" | "status" | "route" | "path" | "error"> & {
		errorKind?: ErrorEvent["errorKind"];
		fingerprint?: string;
	}
): Promise<string> {
	const route = routeTemplate(event);
	const parts = event.fingerprint
		? [1, event.service, event.fingerprint]
		: event.errorKind === "browser"
			? browserParts(event)
			: event.error
				? [
						event.service,
						event.error.name,
						normalize(event.error.message),
						topFrame(event.error.stack),
						route,
					]
				: [event.service, event.method, route, event.status];
	const digest = await crypto.subtle.digest(
		"SHA-1",
		new TextEncoder().encode(JSON.stringify(parts))
	);
	return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
