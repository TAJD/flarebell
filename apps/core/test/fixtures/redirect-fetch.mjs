const realFetch = globalThis.fetch;
const target = process.env.TEST_API_ORIGIN;

globalThis.fetch = (input, init) =>
	realFetch(String(input).replace("https://api.cloudflare.com", target), init);
