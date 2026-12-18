import type { Env } from "../env";

export interface Email {
	to: string;
	subject: string;
	text: string;
	html: string;
}

export interface Notifier {
	send(email: Email): Promise<void>;
}

export function createNotifier(env: Pick<Env, "EMAIL" | "EMAIL_FROM" | "PUBLIC_URL">): Notifier {
	const from = {
		name: "Flarebell",
		email: env.EMAIL_FROM || `alerts@${new URL(env.PUBLIC_URL).hostname}`,
	};
	return {
		async send(email) {
			await env.EMAIL.send({ from, ...email });
		},
	};
}

export function describeError(err: unknown): string {
	const { code, message } = (err ?? {}) as { code?: string; message?: string };
	return [code, message ?? String(err)].filter(Boolean).join(": ");
}
