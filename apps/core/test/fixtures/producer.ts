import { Hono } from "hono";
import { type FlarebellBinding, flarebell } from "../../../../middleware/hono";

type ProducerEnv = { Bindings: { FLAREBELL: FlarebellBinding } };

export function createProducer(service: string) {
	const app = new Hono<ProducerEnv>();
	app.use(flarebell<ProducerEnv>({ service }));
	app.onError((_, c) => c.json({ error: "Internal Server Error" }, 500));
	app.get("/orders/:id", (c) => {
		throw new TypeError(`Order ${c.req.param("id")} has no customer`);
	});
	return app;
}
