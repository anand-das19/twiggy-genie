import { readFile, writeFile } from "node:fs/promises";
import { compile } from "json-schema-to-typescript";

const schema = JSON.parse(await readFile(new URL("../../contracts/schemas.json", import.meta.url), "utf8"));
const names = Object.keys(schema.$defs);
const types = await compile({
  $defs: schema.$defs,
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(names.map((name) => [name, { $ref: `#/$defs/${name}` }])),
  required: names,
}, "Payloads", {
  bannerComment: "// Generated from contracts/schemas.json by npm run generate:types.",
  ignoreMinAndMaxItems: true,
});

await writeFile(new URL("../src/payloads.ts", import.meta.url), types);
