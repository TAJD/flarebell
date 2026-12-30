// What the pages say about the people on a team and the emails they are sent.

import type { ServiceCtx } from "../services/context";
import { LinkTooSoon, type Person, PLAN_RESTRICTED } from "../services/members";
import { memberOperations, runOperation } from "./operations";

export const personStatus = ({ confirmed, expired }: Person) => {
	if (confirmed) return "Confirmed";
	return expired ? "Their link has expired" : "Waiting for them to confirm";
};

export const NOT_SENT = {
	restricted:
		"On the Workers Free plan, Cloudflare only delivers to addresses verified in your account. Add the address as a destination in Email Routing, then press Send a new link.",
	failed: "Check your email settings, then press Send a new link.",
	soon: "A link was sent less than a minute ago, and it still works. If it doesn't arrive, wait a minute, then press Send a new link.",
};

export type EmailCode = "sent" | keyof typeof NOT_SENT;

export const readEmailCode = (code: string | undefined): EmailCode | undefined =>
	code === "sent" || Object.hasOwn(NOT_SENT, code ?? "") ? (code as EmailCode) : undefined;

/** Undefined when no email was needed, because the address was confirmed already. */
export function emailCode(result: object): EmailCode | undefined {
	if (!("confirmation" in result)) return undefined;
	const { sent, error } = result.confirmation as { sent: boolean; error?: string };
	if (sent) return "sent";
	return error === PLAN_RESTRICTED ? "restricted" : "failed";
}

export async function sendNewLink(
	ctx: ServiceCtx,
	ids: { teamId: string; memberId: string }
): Promise<EmailCode | undefined> {
	try {
		return emailCode(await runOperation(memberOperations.update, ctx, ids));
	} catch (err) {
		if (err instanceof LinkTooSoon) return "soon";
		throw err;
	}
}
