import { type ErrorEvent, ErrorEventSchema, scrub } from "@flarebell/shared";

export interface Issue {
	path: string;
	code: string;
}

export function validateEvent(
	input: unknown
): { event: ErrorEvent; issues?: undefined } | { event?: undefined; issues: Issue[] } {
	const parsed = ErrorEventSchema.safeParse(input);
	if (!parsed.success) {
		return {
			issues: parsed.error.issues.map(({ path, code }) => ({ path: path.join("."), code })),
		};
	}
	return { event: scrub(parsed.data) };
}
