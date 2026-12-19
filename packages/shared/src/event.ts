import { z } from "zod";

export const STACK_MAX_BYTES = 4096;

export function truncateBytes(value: string, max: number): string {
	const bytes = new TextEncoder().encode(value);
	if (bytes.length <= max) return value;
	return new TextDecoder().decode(bytes.subarray(0, max), { stream: true });
}

const PYTHON_FRAME = /^ *File "[^"]*", line \d+/;

function throughLastPythonFrame(stack: string): string {
	const lines = stack.split("\n");
	if (lines.some((line) => /^\s*at /.test(line))) return "";
	let end = lines.map((line) => PYTHON_FRAME.test(line)).lastIndexOf(true) + 1;
	while (end > 0 && lines[end]?.startsWith("    ")) end++;
	return lines.slice(0, end).join("\n");
}

function truncateStack(stack: string): string {
	const bytes = new TextEncoder().encode(throughLastPythonFrame(stack));
	if (bytes.length <= STACK_MAX_BYTES) return truncateBytes(stack, STACK_MAX_BYTES);
	const from = bytes.indexOf(10, bytes.length - STACK_MAX_BYTES - 1) + 1;
	return truncateBytes(new TextDecoder().decode(bytes.subarray(from)), STACK_MAX_BYTES);
}

const capped = (max: number) => z.string().transform((s) => truncateBytes(s, max));

const ErrorInfoSchema = z.object({
	name: capped(200),
	message: capped(2048),
	stack: z.string().transform(truncateStack).optional(),
});

export const ErrorEventSchema = z.object({
	service: z.string().min(1).max(100),
	environment: z.string().min(1).max(50).default("production"),
	route: capped(500).optional(),
	path: capped(1000).optional(),
	method: z.string().min(1).max(20),
	fingerprint: z.string().min(1).max(200).optional(),
	status: z.number().int().min(100).max(599),
	error: ErrorInfoSchema.optional(),
	version: z
		.object({
			id: capped(100),
			tag: capped(100).optional(),
			timestamp: capped(50).optional(),
		})
		.optional(),
	headers: z.record(z.string().max(100), capped(500)).optional(),
	count: z.number().int().min(1).max(1_000_000).default(1),
	timestamp: z
		.number()
		.int()
		.positive()
		.default(() => Math.floor(Date.now() / 1000)),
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
