import type { Context } from "hono";
import { type ServiceError, ValidationError } from "../services/errors";

const STATUS = { validation: 400, not_found: 404, conflict: 409, forbidden: 403 } as const;

export const errorBody = (err: ServiceError) => ({
	error: err.message,
	...(err instanceof ValidationError ? { issues: err.issues } : {}),
});

export function serviceErrorResponse(c: Context, err: ServiceError): Response {
	return c.json(errorBody(err), STATUS[err.kind]);
}
