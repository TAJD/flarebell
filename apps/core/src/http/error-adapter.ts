import type { Context } from "hono";
import { type ServiceError, ValidationError } from "../services/errors";

const STATUS = { validation: 400, not_found: 404, conflict: 409, forbidden: 403 } as const;

export function serviceErrorResponse(c: Context, err: ServiceError): Response {
	const issues = err instanceof ValidationError ? { issues: err.issues } : {};
	return c.json({ error: err.message, ...issues }, STATUS[err.kind]);
}
