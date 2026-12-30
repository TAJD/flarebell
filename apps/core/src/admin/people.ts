// What the pages say about the people on a team and the emails they are sent.

import { type Person, PLAN_RESTRICTED } from "../services/members";

export const personStatus = ({ confirmed, expired }: Person) => {
	if (confirmed) return "Confirmed";
	return expired ? "Their link has expired" : "Waiting for them to confirm";
};

export const NOT_SENT = {
	restricted:
		"On the Workers Free plan, Cloudflare only delivers to addresses verified in your account. Add the address as a destination in Email Routing, then press Send a new link.",
	failed: "Check your email settings, then press Send a new link.",
};

export type EmailCode = "sent" | keyof typeof NOT_SENT;

export const readEmailCode = (code: string | undefined): EmailCode | undefined =>
	code === "sent" || code === "restricted" || code === "failed" ? code : undefined;

/** Undefined when no email was needed, because the address was confirmed already. */
export function emailCode(result: object): EmailCode | undefined {
	if (!("confirmation" in result)) return undefined;
	const { sent, error } = result.confirmation as { sent: boolean; error?: string };
	if (sent) return "sent";
	return error === PLAN_RESTRICTED ? "restricted" : "failed";
}
