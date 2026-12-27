// Stands in for the module where an app creates its client, as the TypeScript guide shows.
import type { Flarebell } from "../../client";

export const flarebell: Flarebell = { report: () => {}, flush: async () => {} };
