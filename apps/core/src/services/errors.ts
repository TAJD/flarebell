import type { z } from "zod";

export abstract class ServiceError extends Error {
	abstract readonly kind: "validation" | "not_found" | "conflict" | "forbidden";
}

export interface FieldIssue {
	field: string;
	message: string;
}

export class ValidationError extends ServiceError {
	readonly kind = "validation";
	constructor(readonly issues: FieldIssue[]) {
		super("Validation failed");
	}

	static fromZod(error: z.ZodError): ValidationError {
		return new ValidationError(
			error.issues.map(({ path, message }) => ({ field: path.join("."), message }))
		);
	}
}

export class NotFoundError extends ServiceError {
	readonly kind = "not_found";
}

export class ConflictError extends ServiceError {
	readonly kind = "conflict";
}

export class ForbiddenError extends ServiceError {
	readonly kind = "forbidden";
}

export async function orConflict<T>(write: Promise<T>, message: string): Promise<T> {
	try {
		return await write;
	} catch (err) {
		if (String(err).includes("UNIQUE constraint failed")) throw new ConflictError(message);
		throw err;
	}
}
