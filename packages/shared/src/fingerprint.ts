import type { ErrorEvent } from "./event";
import { normalize, routeTemplate } from "./normalize";

export function topFrame(stack: string | undefined): string {
	const frame = stack?.match(/^\s+at (.+)$/m)?.[1] ?? "";
	return frame.replace(/(?::\d+){1,2}(?=\)?$)/, "").trim();
}

export async function fingerprint(
	event: Pick<ErrorEvent, "service" | "method" | "status" | "route" | "path" | "error"> & {
		fingerprint?: string;
	}
): Promise<string> {
	const route = routeTemplate(event);
	const parts = event.fingerprint
		? [1, event.service, event.fingerprint]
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
