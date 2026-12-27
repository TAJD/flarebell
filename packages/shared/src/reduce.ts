import { type ErrorEvent, messageMayBeCut } from "./event";
import { collapsePath, normalize } from "./normalize";

export const PRIVACY_LEVELS = ["standard", "masked", "location"] as const;
export type PrivacyLevel = (typeof PRIVACY_LEVELS)[number];

// Each takes a trimmed line, and only one that holds code positions and nothing else.
// They must stay linear on long lines.
const SCRIPT_FRAMES = [
	/^at (?:(?:async|new) )*[^\s()]+(?: \[as [^\s\]]+\])? ?\((?:(?:[./\\<(]|[\w$@~+-]+[./\\:])[^\n]*:\d+(?::\d+)?|[a-z][a-z\d+.-]*:\/\/[^\s()]*|native|<anonymous>|index \d+|Native Method)\)$/i,
	/^at (?:async )?(?=\S*[./\\<])(?:\S+:\d+:\d+|[a-z][a-z\d+.-]*:\/\/\S+)$/i,
	/^at (?:async )?[a-z]:\\[^\n]*\.[cm]?[jt]sx?:\d+:\d+$/i,
	// Firefox and Safari.
	/^(?:(?:global|module|eval) code|(?:[\w ]+\*)?[^\s@]*)@(?:(?:blob:)?[a-z][a-z\d+.-]*:\/\/\S+|\[native code\])$/i,
];
const OTHER_FRAMES = [
	// Python.
	/^File "[^"]*", line \d+(?:, in (?:<\w+>|[\w.]+))?$/,
	// Elixir and Erlang, with an arity and no arguments.
	/^(?:\([a-z]\w* [^\s()]+\) )?[^\s:"]+\.(?:ex|exs|erl|hrl):\d+(?::\d+)?: (?:anonymous fn(?:\/\d+)? in )*[^\s("']*(?:"[^"\s]*")?\/\d+$/,
];
const POSITION = /(?::\d+){0,2}\)?$/;

function frame(line: string): string | undefined {
	const trimmed = line.trim();
	if (OTHER_FRAMES.some((re) => re.test(trimmed))) return line;
	if (!SCRIPT_FRAMES.some((re) => re.test(trimmed))) return;
	const query = line.indexOf("?");
	return query < 0 ? line : line.slice(0, query) + (POSITION.exec(line.slice(query))?.[0] ?? "");
}

// Masking can leave a quote next to a new neighbour, which then opens a quoted value.
function mask(text: string): string {
	const masked = normalize(text);
	return masked === text ? text : mask(masked);
}

export function reduceEvent(event: ErrorEvent, level: PrivacyLevel): ErrorEvent {
	if (level === "standard") return event;
	const { path, error, headers: _, ...rest } = event;
	// A line of the message is never kept as a frame: it can be written to look like one, and
	// only here is the message still there to tell it by. Past a cut it isn't.
	const cut = messageMayBeCut(error?.message ?? "");
	const repeated = (line: string) =>
		line.trim() !== "" && (error?.message.includes(line.trim()) ?? false);
	const stack = ((!cut && error?.stack) || "")
		.split("\n")
		.flatMap((line) => {
			if (repeated(line)) return [];
			return frame(line) ?? (level === "masked" ? mask(line) || [] : []);
		})
		.join("\n");
	return {
		...rest,
		...(path !== undefined && { path: collapsePath(path) }),
		...(error && {
			error: {
				name: error.name,
				message: level === "masked" ? mask(error.message) : "",
				...(stack && { stack }),
			},
		}),
	};
}
