const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const QUOTED = /(?<!\w)(["'`])(?:(?!\1)[^\n])*\1(?!\w)/g;
const ID = /\b(?=\w*\d)(?=\w*[a-z])\w{8,}\b/gi;
const NUMBER = /\d+(?:\.\d+)?/g;

export function normalize(message: string): string {
	return message
		.replace(QUOTED, "<str>")
		.replace(UUID, "<uuid>")
		.replace(ID, "<id>")
		.replace(NUMBER, "<n>")
		.trim();
}

const ID_SEGMENTS = [
	/^\d+$/,
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i,
	/^[a-z]+-\d+$/i,
	/^(?=.*\d)[\w-]{8,}$/,
];

export function collapsePath(path: string): string {
	return path
		.split(/[?#]/, 1)[0]
		.split("/")
		.map((segment) => (ID_SEGMENTS.some((id) => id.test(segment)) ? ":id" : segment))
		.join("/");
}

export function routeTemplate(event: { route?: string; path?: string }): string {
	const { route, path } = event;
	if (route && route !== "*" && route !== "/*") return route;
	return path ? collapsePath(path) : (route ?? "");
}
