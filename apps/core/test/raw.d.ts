declare module "*.sql?raw" {
	const sql: string;
	export default sql;
}

// The Worker shown in the docs, which is plain JavaScript there.
declare module "*/pagerduty-worker.js" {
	const worker: { fetch(request: Request, env: object): Promise<Response> };
	export default worker;
}
