import type { ErrorEvent, ErrorKind } from "@flarebell/shared";

type Titled = Pick<ErrorEvent, "method" | "status" | "error"> & {
	errorKind?: ErrorKind;
};

export function errorTitle({ errorKind, method, status, error }: Titled, route: string): string {
	const name = error?.name ?? status;
	switch (errorKind) {
		case "page":
		case "job":
		case "process":
			return `${name} in ${route ? `${errorKind} ${route}` : `a ${errorKind}`}`;
		case "log":
			return route ? `${name} logged by ${route}` : `${name} in the log`;
		case "browser":
			return `${name} in the browser${route ? ` on ${route}` : ""}`;
		default:
			return `${name} in ${method} ${route}`;
	}
}
