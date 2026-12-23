/** Writes the files made from the table: `bun packages/api/generate.ts`. */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { openapi, page } from "./src/reference";

writeFileSync(join(import.meta.dir, "openapi.json"), `${JSON.stringify(openapi(), null, "\t")}\n`);
writeFileSync(join(import.meta.dir, "../../docs/api.md"), page());
