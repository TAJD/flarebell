import type { Context, Env, MiddlewareHandler } from "hono";
import { routePath } from "hono/route";

const WINDOW_MS = 10_000;
const MESSAGE_MAX = 2048;
const STACK_MAX = 4096;

export interface FlarebellBinding {
	report(event: object): Promise<unknown>;
}

export interface FlarebellOptions<E extends Env> {
	service: string;
	environment?: (env: E["Bindings"]) => string | undefined;
}

interface Version {
	id: string;
	tag?: string;
	timestamp?: string;
}

interface Window {
	endsAt: number;
	skipped: number;
}

const URL_QUERY = /(\bhttps?:\/\/[^\s?#"'`]+)\?[^\s"'`)]*/gi;
const POSTGRES_KEY = /(\bKey \([^\n=]{0,200}\)=\()([^\n]*)/g;
const BEARER = /\b(Bearer[ \t]+)([\w.~+/-]{8,}=*)/gi;
const JWT = /eyJ[\w-]*(\.eyJ[\w-]*\.[\w-]*)?/g;
const TOKEN =
	/(?<![A-Za-z0-9])(?:(?:gh[pousr]|npm)_[A-Za-z0-9]{16,}|github_pat_\w{20,}|(?:sk|rk)_(?:live|test)_[A-Za-z0-9]{10,}|whsec_[A-Za-z0-9]{16,}|fbt_[\w.-]{20,}|sk-[\w-]{20,}|xox[abeoprs]-[A-Za-z0-9-]{10,}|glpat-[\w-]{20,}|(?:AKIA|ASIA)[0-9A-Z]{16})/g;
const MAYBE_EMAIL = /[\w.+-]+(@[\w-]+(?:\.[\w-]+)+)?/g;
// The inner lookbehind leaves a product version such as Chrome/120.0.0.0.
const IPV4 =
	/(?<![\w.])(?<!(?<![\w./-])[A-Za-z][\w.-]*\/)(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\w|\.\d)/g;
const HEX_AND_COLONS = /[0-9A-Fa-f:]{2,}/g;
const DIGIT_GROUPS = /\d+(?:[ -]\d+)*/g;

function ipv6(run: string, offset: number, text: string): string {
	const from = run.startsWith(":") && !run.startsWith("::") ? 1 : 0;
	const to = run.endsWith(":") && !run.endsWith("::") ? -1 : run.length;
	const address = run.slice(from, to);
	const end = offset + from + address.length;
	if (/\w/.test(text.charAt(offset + from - 1)) || /\w/.test(text.charAt(end))) return run;
	const groups = address.split(":");
	const filled = groups.filter(Boolean);
	const halves = address.split("::").length;
	const whole = halves === 1 && groups.length === 8 && filled.length === 8;
	const short = halves === 2 && filled.length < 8 && !address.includes(":::") && /\d/.test(address);
	if (!(whole || short) || filled.some((group) => group.length > 4)) return run;
	return `${run.slice(0, from)}[ip]${run.slice(from + address.length)}`;
}

function luhn(digits: string): boolean {
	let sum = 0;
	for (let i = 0; i < digits.length; i++) {
		const digit = Number(digits[digits.length - 1 - i]) * (i % 2 ? 2 : 1);
		sum += digit > 9 ? digit - 9 : digit;
	}
	return sum % 10 === 0;
}

function cards(run: string, offset: number, text: string): string {
	if (run.length < 13) return run;
	const parts = run.split(/([ -])/);
	const stuckBefore = /[\w.]/.test(text.charAt(offset - 1));
	const after = offset + run.length;
	const stuckAfter = /^(?:\w|\.\d)/.test(text.slice(after, after + 2));
	let out = "";
	for (let i = 0; i < parts.length; i += 2) {
		let last = -1;
		// Cards start with 2 to 6. Millisecond timestamps start with 1.
		if (/^[2-6]/.test(parts[i]) && !(i === 0 && stuckBefore)) {
			let digits = "";
			for (let j = i; j < parts.length && digits.length + parts[j].length <= 19; j += 2) {
				digits += parts[j];
				const stuck = j === parts.length - 1 && stuckAfter;
				if (digits.length >= 13 && !stuck && luhn(digits)) last = j;
			}
		}
		out += last < 0 ? parts[i] : "[card]";
		if (last >= 0) i = last;
		out += parts[i + 1] ?? "";
	}
	return out;
}

// Longer text is read this far and no further.
const LONGEST = 8192;
const UNFINISHED_BEARER = /\bBearer[ \t]+[\w.~+/=-]*$/i;

// The start of a long text, without anything at its end that may be half a value.
function headOf(input: string): string {
	if (input.length <= LONGEST) return input;
	const head = input.slice(0, LONGEST);
	const bearer = head.search(UNFINISHED_BEARER);
	let end = bearer < 0 ? head.length : bearer;
	const key = head.lastIndexOf("Key (", end);
	if (key > head.lastIndexOf("\n", end)) end = key;
	while (
		end > 0 &&
		(/[\w.+@:-]/.test(head.charAt(end - 1)) ||
			(head.charAt(end - 1) === " " && /\d/.test(head.charAt(end - 2))))
	) {
		end--;
	}
	return head.slice(0, end);
}

const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
const QUOTED = /(?<!\w)(["'`])(?:(?!\1)[^\n])*\1(?!\w)/g;
const ID = /\b(?=\w*\d)(?=\w*[a-z])\w{8,}\b/gi;
const NUMBER = /\d+(?:\.\d+)?/g;
const ID_SEGMENT =
	/^(?:\d+|[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}|[a-z]+-\d+|\[(?:card|token)\]|(?=.*\d)[\w-]{8,})$/i;

const scrub = (text: string) =>
	text
		.replace(URL_QUERY, "$1")
		.replace(POSTGRES_KEY, (_, key: string, rest: string) => {
			const close = rest.lastIndexOf(")");
			return `${key}[value]${close < 0 ? "" : rest.slice(close)}`;
		})
		.replace(BEARER, (all, scheme: string, value: string) =>
			/\d/.test(value) || value.length >= 24 ? `${scheme}[token]` : all
		)
		.replace(JWT, (run, rest?: string) => (rest ? "[token]" : run))
		.replace(TOKEN, "[token]")
		.replace(MAYBE_EMAIL, (run, domain?: string) => (domain ? "[email]" : run))
		.replace(IPV4, "[ip]")
		.replace(HEX_AND_COLONS, ipv6)
		.replace(DIGIT_GROUPS, cards);

const normalize = (message: string) =>
	message
		.replace(QUOTED, "<str>")
		.replace(UUID, "<uuid>")
		.replace(ID, "<id>")
		.replace(/\[card\]/g, "<n>")
		.replace(/\[ip\]/g, "<n>.<n>")
		.replace(NUMBER, "<n>")
		.trim();

const collapsePath = (path: string) =>
	path
		.split("/")
		.map((segment) => (ID_SEGMENT.test(segment) ? ":id" : segment))
		.join("/");

function describe(thrown: unknown) {
	const { name, message, stack } =
		thrown instanceof Error
			? thrown
			: { name: "NonErrorThrown", message: String(thrown), stack: undefined };
	return {
		name,
		message: scrub(headOf(message)).slice(0, MESSAGE_MAX),
		...(stack && { stack: scrub(headOf(stack)).slice(0, STACK_MAX) }),
	};
}

function toEvent<E extends Env>(
	c: Context<E>,
	{ service, environment }: FlarebellOptions<E>,
	status: number,
	thrown: unknown
) {
	const env = c.env as { CF_VERSION_METADATA?: Version };
	const version = env.CF_VERSION_METADATA;
	return {
		service,
		environment: environment?.(c.env),
		route: routePath(c),
		path: scrub(c.req.path),
		method: c.req.method,
		status,
		error: thrown === undefined ? undefined : describe(thrown),
		version: version && { id: version.id, tag: version.tag, timestamp: version.timestamp },
	};
}

function dedupeKey({ route, path, method, status, error }: ReturnType<typeof toEvent>): string {
	const template = route && route !== "*" && route !== "/*" ? route : collapsePath(path);
	if (!error) return JSON.stringify([method, template, status]);
	const frame = error.stack?.match(/^\s+at (.+)$/m)?.[1].replace(/(?::\d+){1,2}(?=\)?$)/, "");
	return JSON.stringify([error.name, normalize(error.message), frame, template]);
}

export function flarebell<E extends Env = Env>(options: FlarebellOptions<E>): MiddlewareHandler<E> {
	const windows = new Map<string, Window>();

	function capture(c: Context<E>, status: number, thrown: unknown): void {
		const event = toEvent(c, options, status, thrown);
		const binding = (c.env as { FLAREBELL: FlarebellBinding }).FLAREBELL;
		const send = async (count: number) => {
			try {
				await binding.report({ ...event, count });
			} catch {}
		};

		const key = dedupeKey(event);
		const now = Date.now();
		const window = windows.get(key) ?? { endsAt: 0, skipped: 0 };
		const restart = () => {
			const { skipped } = window;
			window.skipped = 0;
			window.endsAt = Date.now() + WINDOW_MS;
			return skipped;
		};

		if (window.endsAt <= now) {
			for (const [other, { endsAt, skipped }] of windows) {
				if (endsAt <= now && skipped === 0) windows.delete(other);
			}
			windows.set(key, window);
			c.executionCtx.waitUntil(send(1 + restart()));
			return;
		}

		window.skipped += 1;
		if (window.skipped > 1) return;
		c.executionCtx.waitUntil(
			new Promise((resolve) => setTimeout(resolve, window.endsAt - now)).then(() =>
				window.skipped > 0 ? send(restart()) : undefined
			)
		);
	}

	function safely(c: Context<E>, status: number, thrown: unknown): void {
		try {
			capture(c, status, thrown);
		} catch {}
	}

	return async (c, next) => {
		try {
			await next();
		} catch (thrown) {
			safely(c, 500, thrown);
			throw thrown;
		}
		if (c.res.status >= 500) safely(c, c.res.status, c.error);
	};
}
