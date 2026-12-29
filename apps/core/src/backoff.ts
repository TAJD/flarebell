export const retryDelaySec = (attempts: number) => Math.min(30 * 2 ** (attempts - 1), 60 * 60);
