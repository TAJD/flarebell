export interface ErrorContext {
	/** What failed. The default is "request". Any other kind needs the thrown error. */
	errorKind?: "request" | "page" | "job" | "process" | "log" | "browser" | undefined;
	method?: string | undefined;
	route?: string | undefined;
	path?: string | undefined;
	status?: number | undefined;
	fingerprint?: string | undefined;
}

export interface FlarebellSettings {
	url?: string | undefined;
	integrationId?: string | undefined;
	keyId?: string | undefined;
	privateKey?: string | undefined;
	/** An Access service token, if Flarebell's `/v1` is behind Cloudflare Access. */
	accessClientId?: string | undefined;
	accessClientSecret?: string | undefined;
	version?: { id: string; tag?: string | undefined; timestamp?: string | undefined } | undefined;
}

export interface Flarebell {
	report(thrown: unknown, context: ErrorContext): void;
	flush(): Promise<void>;
}

interface ErrorBody {
	name: string;
	message: string;
	stack?: string;
}

interface EventBody {
	errorKind: ErrorContext["errorKind"];
	method: string | undefined;
	route: string | undefined;
	path: string | undefined;
	status: number | undefined;
	fingerprint: string | undefined;
	error: ErrorBody | undefined;
	version: Version | undefined;
}

interface Version {
	id: string;
	tag: string | undefined;
	timestamp: string | undefined;
}

interface Window {
	endsAt: number;
	skipped: number;
	event: EventBody;
}

interface Held {
	json: string;
	bytes: number;
}

interface Reply {
	status: number;
	retryAfter?: number | undefined;
	text: string;
}

type Outcome =
	| { kind: "done" }
	| { kind: "drop" }
	| { kind: "retry"; wait?: number | undefined }
	| { kind: "auth" };

const WINDOW_MS = 10_000;
const FETCH_TIMEOUT_MS = 5_000;
const STALL_MS = 5_000;
const FLUSH_MAX_MS = 15_000;
const RENEW_BEFORE_MS = 5 * 60_000;
const BACKOFF_START_MS = 2_000;
const BACKOFF_MAX_MS = 5 * 60_000;
const RETRY_AFTER_MAX_SEC = 300;
const AUTH_PAUSE_MS = 5 * 60_000;
const LOG_EVERY_MS = 5 * 60_000;
const MAX_EVENTS = 100;
const MAX_BODY_BYTES = 256 * 1024;
const MAX_HELD = 200;
const MAX_WINDOWS = 300;

const MESSAGE_MAX = 2048;
const STACK_MAX = 4096;
const PATH_MAX = 1000;
const ROUTE_MAX = 500;
const NAME_MAX = 200;
const METHOD_MAX = 20;
const OTHER_KINDS = ["page", "job", "process", "log", "browser"] as const;
const FINGERPRINT_MAX = 200;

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

const encoder = new TextEncoder();
const cut = (text: string, max: number) => (text.length > max ? text.slice(0, max) : text);
const str = (value: unknown) => (typeof value === "string" && value ? value : undefined);

function attempt<T>(get: () => T): T | undefined {
	try {
		return get();
	} catch {
		return undefined;
	}
}

const text = (value: unknown) =>
	typeof value === "string" ? value : value == null ? undefined : String(value);

function clean(input: string, max: number, withoutQuery = false): string {
	let head = headOf(input);
	const query = withoutQuery ? head.search(/[?#]/) : -1;
	if (query >= 0) head = head.slice(0, query);
	return cut(scrub(head), max);
}

function describe(thrown: unknown): ErrorBody {
	const error = attempt(
		() => thrown instanceof Error || Object.prototype.toString.call(thrown) === "[object Error]"
	);
	const fields = thrown as Error;
	const name = error ? attempt(() => text(fields.name)) : "NonErrorThrown";
	const message = error
		? attempt(() => text(fields.message))
		: typeof thrown === "string"
			? thrown
			: (attempt(() => JSON.stringify(thrown)) ?? attempt(() => String(thrown)));
	const stack = error ? attempt(() => text(fields.stack)) : undefined;
	return {
		name: clean(name ?? "Error", NAME_MAX),
		message: clean(message ?? "", MESSAGE_MAX),
		...(stack && { stack: clean(stack, STACK_MAX) }),
	};
}

function toEvent(thrown: unknown, context: unknown, version: EventBody["version"]): EventBody {
	const read = (key: keyof ErrorContext) => attempt(() => (context as ErrorContext)[key]);
	const method = str(read("method"));
	const route = str(read("route"));
	const path = str(read("path"));
	const fingerprint = str(read("fingerprint"));
	const status = read("status");
	const kind = read("errorKind");
	// A request is sent without a kind, as a Flarebell from before kinds expects.
	const errorKind = OTHER_KINDS.find((k) => k === kind);
	return {
		errorKind,
		method: errorKind && !method ? undefined : clean(method ?? "UNKNOWN", METHOD_MAX),
		route: route && clean(route, ROUTE_MAX, true),
		path: path && clean(path, PATH_MAX, true),
		status:
			typeof status === "number" && Number.isInteger(status) && status >= 100 && status <= 599
				? status
				: errorKind
					? undefined
					: 500,
		fingerprint: fingerprint && cut(fingerprint, FINGERPRINT_MAX),
		error: thrown === undefined ? undefined : describe(thrown),
		version,
	};
}

function groupKey(event: EventBody): string {
	const { errorKind, route, path, method, status, fingerprint, error } = event;
	if (fingerprint) return JSON.stringify(["fingerprint", fingerprint]);
	const template = route && route !== "*" && route !== "/*" ? route : collapsePath(path ?? "");
	if (!error) return JSON.stringify([method, template, status]);
	// Flarebell groups these by parts that this file doesn't read, so merge only identical ones.
	if (errorKind === "browser") {
		return JSON.stringify([error.name, error.message, error.stack, template]);
	}
	const frame = error.stack?.match(/^\s+at (.+)$/m)?.[1]?.replace(/(?::\d+){1,2}(?=\)?$)/, "");
	return JSON.stringify([error.name, normalize(error.message), frame, template]);
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => {
		const timer: unknown = setTimeout(resolve, ms);
		(timer as { unref?: () => void }).unref?.();
	});
}

function readRetryAfter(header: string | null): number | undefined {
	if (!header || !/^\d{1,6}$/.test(header.trim())) return undefined;
	return Math.max(1, Math.min(Number(header), RETRY_AFTER_MAX_SEC)) * 1000;
}

function base64url(bytes: Uint8Array): string {
	return btoa(String.fromCharCode(...bytes))
		.replace(/\+/g, "-")
		.replace(/\//g, "_")
		.replace(/=+$/, "");
}

export function createFlarebell(settings: FlarebellSettings): Flarebell {
	const read = (key: keyof FlarebellSettings) => attempt(() => settings[key]);
	const url = str(read("url"));
	const integrationId = str(read("integrationId"));
	const keyId = str(read("keyId"));
	const pem = str(read("privateKey"));
	const accessId = str(read("accessClientId"));
	const accessSecret = str(read("accessClientSecret"));
	const access =
		accessId && accessSecret
			? { "CF-Access-Client-Id": accessId, "CF-Access-Client-Secret": accessSecret }
			: undefined;
	const versionInput = attempt(() => settings.version);
	const versionId = str(attempt(() => versionInput?.id));
	const tag = str(attempt(() => versionInput?.tag));
	const timestamp = str(attempt(() => versionInput?.timestamp));
	const version = versionId
		? {
				id: cut(versionId, 100),
				tag: tag && cut(tag, 100),
				timestamp: timestamp && cut(timestamp, 50),
			}
		: undefined;

	const missing = [
		[url && attempt(() => new URL(url)), "FLAREBELL_URL"],
		[integrationId, "FLAREBELL_INTEGRATION_ID"],
		[keyId, "FLAREBELL_KEY_ID"],
		[pem, "FLAREBELL_PRIVATE_KEY"],
	].flatMap(([value, name]) => (value ? [] : [name as string]));
	const enabled = missing.length === 0;
	const base = (url ?? "").replace(/\/+$/, "");

	const loggedAt = new Map<string, number>();
	const queue: Held[] = [];
	const windows = new Map<string, Window>();
	let token: { value: string; renewAt: number } | undefined;
	let signing: Promise<{ token: string } | Outcome> | undefined;
	let signingUntil = 0;
	let pumping: Promise<void> | undefined;
	let generation = 0;
	let busyUntil = 0;
	let notBefore = 0;
	let pausedUntil = 0;
	let failures = 0;
	let locked = 0;

	function warn(kind: string, message: string): void {
		const now = Date.now();
		if (now - (loggedAt.get(kind) ?? -Infinity) < LOG_EVERY_MS) return;
		loggedAt.set(kind, now);
		try {
			console.warn(`[flarebell] ${message}`);
		} catch {}
	}

	if (!enabled) {
		try {
			console.warn(
				`[flarebell] Not reporting errors. Missing or unusable settings: ${missing.join(", ")}.`
			);
		} catch {}
	} else if (!access && (accessId || accessSecret)) {
		warn(
			"access",
			`Not sending the Access service token. Missing setting: ${accessId ? "FLAREBELL_ACCESS_CLIENT_SECRET" : "FLAREBELL_ACCESS_CLIENT_ID"}.`
		);
	}

	const paused = () => Date.now() < pausedUntil;

	function enqueue(event: EventBody, count: number): void {
		if (paused()) return;
		if (queue.length >= MAX_HELD) {
			warn("full", "Too many errors are waiting to be sent. New ones are being dropped.");
			return;
		}
		const json = JSON.stringify({ ...event, count, timestamp: Math.floor(Date.now() / 1000) });
		queue.push({ json, bytes: encoder.encode(json).length });
		void pump();
	}

	const take = (window: Window) => {
		const { skipped } = window;
		window.skipped = 0;
		return skipped;
	};

	function repeat(window: Window): void {
		try {
			if (window.skipped === 0) return;
			window.endsAt = Date.now() + WINDOW_MS;
			enqueue(window.event, take(window));
		} catch {}
	}

	function capture(event: EventBody): void {
		const key = groupKey(event);
		const now = Date.now();
		let window = windows.get(key);
		if (!window) {
			for (const [other, { endsAt, skipped }] of windows) {
				if (endsAt <= now && skipped === 0) windows.delete(other);
			}
			if (windows.size >= MAX_WINDOWS) return;
			window = { endsAt: 0, skipped: 0, event };
			windows.set(key, window);
		}
		if (window.endsAt <= now) {
			window.event = event;
			window.endsAt = now + WINDOW_MS;
			enqueue(event, 1 + take(window));
			return;
		}
		window.skipped += 1;
		if (window.skipped === 1) {
			const target = window;
			void sleep(window.endsAt - now).then(() => repeat(target));
		}
	}

	async function post(
		path: string,
		headers: Record<string, string>,
		body?: string
	): Promise<Reply> {
		busyUntil = Date.now() + FETCH_TIMEOUT_MS + STALL_MS;
		try {
			const res = await fetch(base + path, {
				method: "POST",
				headers: { ...headers, ...access },
				// A redirect would carry the service token to wherever it points.
				...(access && { redirect: "manual" as const }),
				...(body !== undefined && { body }),
				signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
			});
			return {
				status: res.status,
				retryAfter: readRetryAfter(res.headers.get("retry-after")),
				text: await res.text(),
			};
		} catch {
			return { status: 0, text: "" };
		}
	}

	function unavailable({ status, retryAfter }: Reply): Outcome {
		warn(
			status === 429 ? "limit" : "unavailable",
			status === 429
				? "Flarebell is rate limiting this app (HTTP 429). Errors will be sent later."
				: `Flarebell is not accepting errors right now (${status ? `HTTP ${status}` : "no answer"}). They will be sent later.`
		);
		return { kind: "retry", wait: retryAfter };
	}

	async function requestToken(): Promise<{ token: string } | Outcome> {
		const failed = (): Outcome => {
			warn("key", "The private key can't be used to sign in. Check FLAREBELL_PRIVATE_KEY.");
			return { kind: "auth" };
		};
		let assertion: string;
		try {
			const der = Uint8Array.from(
				atob(
					(pem as string)
						.replace(/\\n/g, "\n")
						.replace(/-----[^-]+-----/g, "")
						.replace(/\s+/g, "")
				),
				(char) => char.charCodeAt(0)
			);
			const key = await crypto.subtle.importKey("pkcs8", der, "Ed25519", false, ["sign"]);
			const iat = Math.floor(Date.now() / 1000);
			const head = base64url(
				encoder.encode(JSON.stringify({ alg: "EdDSA", kid: keyId, typ: "JWT" }))
			);
			const claims = base64url(
				encoder.encode(
					JSON.stringify({
						iss: integrationId,
						aud: "flarebell",
						iat,
						exp: iat + 300,
						jti: crypto.randomUUID(),
					})
				)
			);
			const signature = await crypto.subtle.sign(
				"Ed25519",
				key,
				encoder.encode(`${head}.${claims}`)
			);
			assertion = `${head}.${claims}.${base64url(new Uint8Array(signature))}`;
		} catch {
			return failed();
		}
		const reply = await post("/v1/auth/token", { Authorization: `Bearer ${assertion}` });
		if (reply.status === 401) {
			warn("auth", "Flarebell refused this app's sign-in (HTTP 401).");
			return { kind: "auth" };
		}
		const parsed = attempt(
			() => JSON.parse(reply.text) as { token?: unknown; expires_at?: unknown } | null
		);
		if (reply.status !== 201 || typeof parsed?.token !== "string" || !parsed.token) {
			return unavailable(reply);
		}
		const now = Date.now();
		const expiresAt =
			typeof parsed.expires_at === "number" && Number.isFinite(parsed.expires_at)
				? parsed.expires_at * 1000
				: now + 3_600_000;
		token = { value: parsed.token, renewAt: Math.max(expiresAt - RENEW_BEFORE_MS, now + 60_000) };
		return { token: parsed.token };
	}

	async function signIn(): Promise<{ token: string } | Outcome> {
		if (token && Date.now() < token.renewAt) return { token: token.value };
		if (!signing || Date.now() > signingUntil) {
			signingUntil = Date.now() + FETCH_TIMEOUT_MS + STALL_MS;
			const own = requestToken().finally(() => {
				if (signing === own) signing = undefined;
			});
			signing = own;
		}
		return signing;
	}

	function classify({ status, retryAfter, text: body }: Reply): Outcome {
		if (status === 202) return { kind: "done" };
		if (status === 400 || status === 413 || status === 415) {
			warn("rejected", `Flarebell refused a batch of errors (HTTP ${status}). It was dropped.`);
			return { kind: "drop" };
		}
		if (status === 401) {
			warn("auth", "Flarebell refused this app's token (HTTP 401).");
			return { kind: "auth" };
		}
		return unavailable({ status, retryAfter, text: body });
	}

	async function send(count: number): Promise<Outcome> {
		const body = `{"events":[${queue
			.slice(0, count)
			.map((held) => held.json)
			.join(",")}]}`;
		for (let renewed = false; ; renewed = true) {
			const auth = await signIn();
			if ("kind" in auth) return auth;
			const reply = await post(
				"/v1/events",
				{ Authorization: `Bearer ${auth.token}`, "Content-Type": "application/json" },
				body
			);
			if (reply.status === 401 && !renewed) {
				token = undefined;
				continue;
			}
			return classify(reply);
		}
	}

	function batchCount(): number {
		let total = 12;
		let count = 0;
		for (const { bytes } of queue.slice(0, MAX_EVENTS)) {
			if (total + bytes + 1 > MAX_BODY_BYTES) break;
			total += bytes + 1;
			count += 1;
		}
		return Math.max(count, 1);
	}

	async function drain(run: number): Promise<void> {
		await null;
		while (queue.length > 0 && run === generation) {
			const wait = notBefore - Date.now();
			if (wait > 0) {
				busyUntil = Date.now() + wait + STALL_MS;
				await sleep(wait);
				continue;
			}
			const count = Math.min(locked || batchCount(), queue.length);
			const outcome = await send(count);
			if (run !== generation) return;
			if (outcome.kind === "retry") {
				failures = outcome.wait === undefined ? failures + 1 : failures;
				const backoff = Math.min(BACKOFF_MAX_MS, BACKOFF_START_MS * 2 ** (failures - 1));
				notBefore = Date.now() + (outcome.wait ?? backoff);
				locked = count;
			} else if (outcome.kind === "auth") {
				queue.length = 0;
				token = undefined;
				locked = 0;
				failures = 0;
				pausedUntil = Date.now() + AUTH_PAUSE_MS;
			} else {
				queue.splice(0, count);
				locked = 0;
				failures = 0;
			}
		}
	}

	function pump(): Promise<void> {
		if (pumping && Date.now() > busyUntil) {
			generation += 1;
			pumping = undefined;
		}
		if (!pumping) {
			generation += 1;
			const run = generation;
			busyUntil = Date.now() + STALL_MS;
			const own = drain(run)
				.catch(() => {})
				.finally(() => {
					if (pumping === own) pumping = undefined;
				});
			pumping = own;
		}
		return pumping;
	}

	return {
		report(thrown, context) {
			try {
				if (!enabled || paused()) return;
				capture(toEvent(thrown, context, version));
			} catch {}
		},
		flush() {
			try {
				if (!enabled) return Promise.resolve();
				for (const window of windows.values()) {
					if (window.skipped > 0) enqueue(window.event, take(window));
				}
				if (queue.length === 0 && !pumping) return Promise.resolve();
				const done = pump();
				if (notBefore - Date.now() > FLUSH_MAX_MS) return Promise.resolve();
				return new Promise<void>((resolve) => {
					const timer = setTimeout(resolve, FLUSH_MAX_MS);
					void done.then(() => {
						clearTimeout(timer);
						resolve();
					});
				});
			} catch {
				return Promise.resolve();
			}
		},
	};
}
