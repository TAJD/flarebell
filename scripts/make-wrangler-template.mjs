import { readFileSync, writeFileSync } from "node:fs";
import { parse } from "smol-toml";

const [source, target] = process.argv.slice(2);
const config = parse(readFileSync(source, "utf8"));
config.main = "worker.js";
config.no_bundle = true;
writeFileSync(target, `${JSON.stringify(config, null, "\t")}\n`);
