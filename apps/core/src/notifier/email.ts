import type { Env } from "../env";

export interface Email {
	to: string;
	subject: string;
	text: string;
	html: string;
	conversation?: string;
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
		async send({ conversation, ...email }) {
			const linked = conversation
				? { headers: await conversationHeaders(conversation, new URL(env.PUBLIC_URL).hostname) }
				: {};
			await env.EMAIL.send({ from, ...email, ...linked });
		},
	};
}

async function conversationHeaders(id: string, host: string): Promise<Record<string, string>> {
	const parent = `<${id}@${host}>`;
	return {
		"In-Reply-To": parent,
		References: parent,
		"Thread-Index": await outlookThreadIndex(id),
	};
}

async function outlookThreadIndex(id: string): Promise<string> {
	const bytes = new Uint8Array(22);
	const filetime = BigInt(Date.now() + 11_644_473_600_000) * 10_000n;
	new DataView(bytes.buffer).setBigUint64(0, filetime);
	const hash = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id));
	bytes.set(new Uint8Array(hash, 0, 16), 6);
	return btoa(String.fromCharCode(...bytes));
}

export function describeError(err: unknown): string {
	const { code, message } = (err ?? {}) as { code?: string; message?: string };
	return [code, message ?? String(err)].filter(Boolean).join(": ");
}
