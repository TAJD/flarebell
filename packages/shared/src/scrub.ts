import type { ErrorEvent } from "./event";

const SECRET_HEADERS = new Set([
	"authorization",
	"proxy-authorization",
	"cookie",
	"set-cookie",
	"cf-access-jwt-assertion",
	"cf-access-client-secret",
	"x-api-key",
]);

const MAYBE_EMAIL = /[\w.+-]+(@[\w-]+(?:\.[\w-]+)+)?/g;
const URL_QUERY = /(\bhttps?:\/\/[^\s?#"'`]+)\?[^\s"'`)]*/gi;

const scrubText = (text: string) =>
	text
		.replace(URL_QUERY, "$1")
		.replace(MAYBE_EMAIL, (run, domain?: string) => (domain ? "[email]" : run));
const dropQuery = (path: string) => path.split(/[?#]/, 1)[0];

export function scrub(event: ErrorEvent): ErrorEvent {
	const { route, path, error, headers } = event;
	return {
		...event,
		...(route !== undefined && { route: dropQuery(route) }),
		...(path !== undefined && { path: scrubText(dropQuery(path)) }),
		...(error && {
			error: {
				name: error.name,
				message: scrubText(error.message),
				...(error.stack !== undefined && { stack: scrubText(error.stack) }),
			},
		}),
		...(headers && {
			headers: Object.fromEntries(
				Object.entries(headers)
					.filter(([name]) => !SECRET_HEADERS.has(name.toLowerCase()))
					.map(([name, value]) => [name, scrubText(value)])
			),
		}),
	};
}
