export const retryDelaySec = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 60 * 60);

// Deliveries before a queue drops a message: max_retries in wrangler.toml, plus the first.
export const LAST_ATTEMPT = 31;
