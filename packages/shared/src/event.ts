import { z } from "zod";

export const STACK_MAX_BYTES = 4096;

export function truncateBytes(value: string, max: number): string {
	const bytes = new TextEncoder().encode(value);
	if (bytes.length <= max) return value;
	return new TextDecoder().decode(bytes.subarray(0, max), { stream: true });
}

const capped = (max: number) => z.string().transform((s) => truncateBytes(s, max));

const ErrorInfoSchema = z.object({
	name: capped(200),
	message: capped(2048),
	stack: capped(STACK_MAX_BYTES).optional(),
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
