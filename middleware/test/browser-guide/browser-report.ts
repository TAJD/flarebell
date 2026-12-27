// Your app's own address, and the addresses its scripts come from.
const SITE = "https://shop.example";
const SCRIPTS = [SITE, "https://cdn.shop.example"];
const MAX_BYTES = 16 * 1024;
// A frame with an address, as Chrome, Firefox and Safari write it. Test one line at a time:
// across a whole stack, a sender can make this pattern run for minutes.
const FRAME = /^(?:\s*at (?:.*\()?|[^@]*@)(https?:\/\/[^\s)]+)/;

export interface BrowserReport {
	name: string;
	message: string;
	stack: string;
	path: string;
}

// Stops reading as soon as the body is too big, whatever its headers claim.
async function readText(request: Request): Promise<string | undefined> {
	const reader = request.body?.getReader();
	if (!reader) return;
	const decoder = new TextDecoder();
	let text = "";
	let bytes = 0;
	for (;;) {
		const { done, value } = await reader.read();
		if (done) return text + decoder.decode();
		bytes += value.length;
		if (bytes > MAX_BYTES) return void reader.cancel();
		text += decoder.decode(value, { stream: true });
	}
}

const text = (value: unknown) => (typeof value === "string" ? value : "");

/** The report in a request, or nothing if it isn't one to pass on. */
export async function readReport(request: Request): Promise<BrowserReport | undefined> {
	if (request.headers.get("Origin") !== SITE) return;
	const body = await readText(request);
	if (!body) return;
	let sent: Partial<Record<keyof BrowserReport, unknown>>;
	try {
		sent = Object(JSON.parse(body));
	} catch {
		return;
	}
	const stack = text(sent.stack);
	const top = stack.split("\n").find((line) => FRAME.test(line));
	const script = FRAME.exec(top ?? "")?.[1];
	if (!script || !SCRIPTS.some((origin) => script.startsWith(`${origin}/`))) return;
	const name = text(sent.name) || "Error";
	return { name, message: text(sent.message), stack, path: text(sent.path) };
}
