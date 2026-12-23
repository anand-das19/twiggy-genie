import { mkdir, readFile, writeFile } from "node:fs/promises";
import { compile } from "json-schema-to-typescript";

const [schemas, contract] = await Promise.all(
  ["schemas.json", "mcp.json"].map(async (file) => {
    const source = await readFile(new URL(`../../contracts/${file}`, import.meta.url), "utf8");
    return JSON.parse(source);
  }),
);
const names = Object.keys(schemas.$defs);
const payloads = await compile({
  $defs: schemas.$defs,
  type: "object",
  additionalProperties: false,
  properties: Object.fromEntries(names.map((name) => [name, { $ref: `#/$defs/${name}` }])),
  required: names,
}, "Payloads", {
  bannerComment: "// Generated from the shared contracts.",
  ignoreMinAndMaxItems: true,
});

function schemaName(reference) {
  const name = /^\.\/schemas\.json#\/\$defs\/([A-Za-z][A-Za-z0-9]*)$/.exec(reference)?.[1];
  if (!names.includes(name)) {
    throw new Error(`Unknown tool schema reference: ${reference}`);
  }
  return JSON.stringify(name);
}

const tools = contract.tools.map(({ name, input_schema, output_schema }) =>
  `  ${JSON.stringify(name)}: { input: Payloads[${schemaName(input_schema)}]; output: Payloads[${schemaName(output_schema)}] };`,
);
const output = new URL("../dist/types/", import.meta.url);
await mkdir(output, { recursive: true });
await writeFile(new URL("contracts.ts", output),
  `${payloads}\nexport interface ToolPayloads {\n${tools.join("\n")}\n}\n`,
);
