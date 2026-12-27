import { z } from "zod";
import { headOf, LONGEST, scrubText } from "./scrub";

export const STACK_MAX_BYTES = 4096;

export function truncateBytes(value: string, max: number): string {
	const bytes = new TextEncoder().encode(value);
	if (bytes.length <= max) return value;
	return new TextDecoder().decode(bytes.subarray(0, max), { stream: true });
}

const MESSAGE_MAX_BYTES = 2048;

const fits = (value: string, max: number) => truncateBytes(value, max) === value;

// Removing comes before cutting: half a value no longer looks like one. Text within the limit
// is left for scrub(), so it comes out as it would have.
const cutScrubbed = (value: string, max: number) =>
	fits(value, max) ? value : truncateBytes(scrubText(headOf(value)), max);

// Cutting can leave up to one character short of the limit.
export const messageMayBeCut = (message: string) =>
	new TextEncoder().encode(message).length >= MESSAGE_MAX_BYTES - 3;

const PYTHON_FRAME = /^ *File "[^"]*", line \d+/;

function throughLastPythonFrame(stack: string): string {
	const lines = stack.split("\n");
	if (lines.some((line) => /^\s*at /.test(line))) return "";
	let end = lines.map((line) => PYTHON_FRAME.test(line)).lastIndexOf(true) + 1;
	while (end > 0 && lines[end]?.startsWith("    ")) end++;
	return lines.slice(0, end).join("\n");
}

function truncateStack(stack: string): string {
	if (fits(stack, STACK_MAX_BYTES)) return stack;
	const python = throughLastPythonFrame(stack);
	if (fits(python, STACK_MAX_BYTES)) return cutScrubbed(stack, STACK_MAX_BYTES);
	// Start on a whole line, so that no value is cut at its start either.
	const start = python.length > LONGEST ? python.indexOf("\n", python.length - LONGEST - 1) + 1 : 0;
	const clean = scrubText(headOf(python.slice(start)));
	const bytes = new TextEncoder().encode(clean);
	if (bytes.length <= STACK_MAX_BYTES) return clean;
	const from = bytes.indexOf(10, bytes.length - STACK_MAX_BYTES - 1) + 1;
	return truncateBytes(new TextDecoder().decode(bytes.subarray(from)), STACK_MAX_BYTES);
}

const capped = (max: number) => z.string().transform((s) => truncateBytes(s, max));

const scrubbed = (max: number) => z.string().transform((s) => cutScrubbed(s, max));

const ErrorInfoSchema = z.object({
	name: capped(200),
	message: scrubbed(MESSAGE_MAX_BYTES),
	stack: z.string().transform(truncateStack).optional(),
});

export const ERROR_KINDS = ["request", "page", "job", "process", "log", "browser"] as const;
export type ErrorKind = (typeof ERROR_KINDS)[number];

const EventFields = z.object({
	service: z.string().min(1).max(100),
	environment: z.string().min(1).max(50).default("production"),
	route: capped(500).optional(),
	path: scrubbed(1000).optional(),
	errorKind: z.enum(ERROR_KINDS).default("request"),
	method: z.string().min(1).max(20).optional(),
	fingerprint: z.string().min(1).max(200).optional(),
	status: z.number().int().min(100).max(599).optional(),
	error: ErrorInfoSchema.optional(),
	version: z
		.object({
			id: capped(100),
			tag: capped(100).optional(),
			timestamp: capped(50).optional(),
		})
		.optional(),
	headers: z.record(z.string().max(100), scrubbed(500)).optional(),
	count: z.number().int().min(1).max(1_000_000).default(1),
	timestamp: z
		.number()
		.int()
		.positive()
		.default(() => Math.floor(Date.now() / 1000)),
});

// Only a web request has a method and a status, so any other kind must say what failed.
export const ErrorEventSchema = EventFields.superRefine((event, ctx) => {
	const missing = (path: string, expected: "string" | "number" | "object") => {
		if (event[path as keyof typeof event] === undefined) {
			ctx.addIssue({ code: "invalid_type", expected, path: [path] });
		}
	};
	if (event.errorKind !== "request") return missing("error", "object");
	missing("method", "string");
	missing("status", "number");
});

export type ErrorInfo = z.output<typeof ErrorInfoSchema>;
export type ErrorEvent = z.output<typeof ErrorEventSchema>;
export type ErrorEventInput = z.input<typeof ErrorEventSchema>;

export function toErrorInfo(thrown: unknown): ErrorInfo {
	if (thrown instanceof Error) {
		return { name: thrown.name, message: thrown.message, stack: thrown.stack };
	}
	let message: string | undefined;
	try {
		message = typeof thrown === "string" ? thrown : JSON.stringify(thrown);
	} catch {}
	return { name: "NonErrorThrown", message: message ?? String(thrown) };
}
