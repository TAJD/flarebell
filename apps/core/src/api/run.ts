// What a call of the API does, for its routes and for MCP.

import {
	ApiListQuery,
	alertOperations,
	listInput,
	type Operation,
	runOperation,
} from "../admin/operations";
import type { Env } from "../env";
import type { ServiceCtx } from "../services/context";
import { ConflictError, ValidationError } from "../services/errors";
import { alertAnswer, listAnswer } from "./format";

export type ApiEnv = { Bindings: Env; Variables: { ctx: ServiceCtx } };

export const MAX_BODY_BYTES = 16 * 1024;

export type AlertOperation = Operation<never, unknown>;

export async function runAlert(operation: AlertOperation, ctx: ServiceCtx, input: unknown) {
	const { list, read } = alertOperations;
	if (operation === (list as AlertOperation)) {
		const query = ApiListQuery.safeParse(input);
		if (!query.success) throw ValidationError.fromZod(query.error);
		const asked = listInput(query.data);
		return listAnswer(await runOperation(list, ctx, asked), asked.tab, ctx.env);
	}
	const show = async (asked: { alertId: string }) =>
		alertAnswer(await runOperation(read, ctx, asked), ctx.env);
	if (operation === (read as AlertOperation)) return show(input as { alertId: string });
	const changed: unknown = await runOperation(operation, ctx, input as never);
	// So that two callers can't both believe they took the alert.
	if (changed === false) {
		throw new ConflictError("Nothing changed: the alert is already like that, or can't be.");
	}
	return show({ alertId: (input as { alertId: string }).alertId });
}
