import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { FormatsPlugin } from "ajv-formats";

const require = createRequire(import.meta.url);
const addFormats: FormatsPlugin = require("ajv-formats");

interface OpenApiOperation {
  operationId: string;
  parameters?: Array<{ name: string; in: string; required: boolean; schema?: { $ref?: string } }>;
  requestBody?: { content?: { "application/json"?: { schema?: { $ref?: string } } } };
  responses: Record<string, { content?: { "application/json"?: { schema?: { $ref?: string } } } }>;
}

interface McpContract {
  version: string;
  transport: { path: string; type: string; protocol_version: string; auth: string };
  tools: Array<{
    name: string;
    input_schema: string;
    output_schema: string;
    operation_id: string;
  }>;
}

export interface ContractCheckSummary {
  version: string;
  schemasCount: number;
  fixturesCount: number;
  operationsCount: number;
  mcpToolsCount: number;
}

function readJson<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, "utf8")) as T;
}

function extractDefName(ref: string | undefined, expectedPrefix: string): string {
  assert.ok(ref && ref.startsWith(expectedPrefix), `Expected schema ref starting with ${expectedPrefix}, got ${ref}.`);
  return ref.slice(expectedPrefix.length);
}

/** Validates shared schemas, fixtures, OpenAPI operations, and MCP tool mappings. */
export function checkContracts(contractsDir = resolve(dirname(fileURLToPath(import.meta.url)), "../../contracts")): ContractCheckSummary {
  const schemas = readJson<{ $defs: Record<string, unknown> }>(resolve(contractsDir, "schemas.json"));
  const openapi = readJson<{ info: { version: string }; paths: Record<string, Record<string, OpenApiOperation>> }>(
    resolve(contractsDir, "openapi.json"),
  );
  const mcp = readJson<McpContract>(resolve(contractsDir, "mcp.json"));
  const fixtures = readJson<Record<string, unknown>>(resolve(contractsDir, "fixtures.json"));

  assert.equal(mcp.version, openapi.info.version, "MCP version must match OpenAPI version.");
  assert.equal(mcp.transport.path, "/mcp", "MCP transport path must be /mcp.");
  assert.equal(mcp.transport.type, "streamable-http", "MCP transport type must be streamable-http.");

  // ChatTurn uses required inside conditional branches for properties declared at the root.
  const ajv = new Ajv2020({ strict: true, strictRequired: false });
  addFormats(ajv);
  ajv.addSchema(schemas, "schemas.json");

  const defNames = Object.keys(schemas.$defs);
  for (const name of defNames) {
    assert.ok(ajv.getSchema(`schemas.json#/$defs/${name}`), `Failed to compile schema $defs/${name}.`);
  }

  for (const [name, example] of Object.entries(fixtures)) {
    const validate = ajv.getSchema(`schemas.json#/$defs/${name}`);
    assert.ok(validate, `Fixture ${name} has no matching definition in schemas.json.`);
    assert.equal(validate(example), true, `Fixture ${name} failed validation: ${ajv.errorsText(validate.errors)}`);
  }

  const operationsById = new Map<string, OpenApiOperation>();
  for (const methods of Object.values(openapi.paths)) {
    for (const operation of Object.values(methods)) {
      assert.ok(operation.operationId, "Every OpenAPI operation requires an operationId.");
      assert.ok(!operationsById.has(operation.operationId), `Duplicate operationId: ${operation.operationId}.`);
      operationsById.set(operation.operationId, operation);

      const reqRef = operation.requestBody?.content?.["application/json"]?.schema?.$ref;
      if (reqRef) {
        const defName = extractDefName(reqRef, "./schemas.json#/$defs/");
        assert.ok(defNames.includes(defName), `OpenAPI requestBody ref ${reqRef} is missing from schemas.json.`);
      }

      assert.ok(operation.responses.default, `Operation ${operation.operationId} requires a default error response.`);
      for (const response of Object.values(operation.responses)) {
        const resRef = response.content?.["application/json"]?.schema?.$ref;
        if (resRef) {
          const defName = extractDefName(resRef, "./schemas.json#/$defs/");
          assert.ok(defNames.includes(defName), `OpenAPI response ref ${resRef} is missing from schemas.json.`);
        }
      }
      assert.equal(
        operation.responses.default.content?.["application/json"]?.schema?.$ref,
        "./schemas.json#/$defs/Error",
        `Operation ${operation.operationId} default response must reference Error.`,
      );
    }
  }

  assert.equal(mcp.tools.length, 8, "MCP contract must define exactly eight tools.");
  const seenTools = new Set<string>();
  for (const tool of mcp.tools) {
    assert.ok(!seenTools.has(tool.name), `Duplicate MCP tool: ${tool.name}.`);
    seenTools.add(tool.name);

    const inputDef = extractDefName(tool.input_schema, "./schemas.json#/$defs/");
    const outputDef = extractDefName(tool.output_schema, "./schemas.json#/$defs/");
    assert.ok(defNames.includes(inputDef), `MCP tool ${tool.name} input_schema missing: ${inputDef}.`);
    assert.ok(defNames.includes(outputDef), `MCP tool ${tool.name} output_schema missing: ${outputDef}.`);

    const operation = operationsById.get(tool.operation_id);
    assert.ok(operation, `MCP tool ${tool.name} references unknown operation_id ${tool.operation_id}.`);

    const openApiReqRef = operation.requestBody?.content?.["application/json"]?.schema?.$ref;
    if (openApiReqRef) {
      assert.equal(tool.input_schema, openApiReqRef, `MCP tool ${tool.name} input_schema must match OpenAPI.`);
    } else if (!operation.parameters?.length) {
      assert.equal(inputDef, "Empty", `MCP tool ${tool.name} with no OpenAPI body/params must use Empty.`);
    }

    const successRefs = Object.entries(operation.responses)
      .filter(([status]) => status !== "default")
      .map(([, response]) => response.content?.["application/json"]?.schema?.$ref);
    assert.ok(
      successRefs.includes(tool.output_schema),
      `MCP tool ${tool.name} output_schema ${tool.output_schema} must match an OpenAPI success response.`,
    );
  }

  // Verify Round 2 brief mandatory contract rules.
  const evalReq = ajv.getSchema("schemas.json#/$defs/EvalTokenRequest")!;
  assert.equal(evalReq({ city: "Bengaluru", diet: "eggetarian", allergens: ["peanut"], budget: 400 }), true);
  assert.equal(evalReq({ profile: fixtures.Profile }), false, "EvalTokenRequest must reject nested profile.");

  const evalRes = ajv.getSchema("schemas.json#/$defs/EvalToken")!;
  assert.equal(evalRes({ token: "a".repeat(32) }), true);
  assert.equal(evalRes(fixtures.Token), false, "EvalToken must reject Token envelope.");

  const dietCheck = ajv.getSchema("schemas.json#/$defs/Diet")!;
  assert.equal(dietCheck("eggetarian"), true, "Diet schema must support eggetarian.");

  const statusCheck = ajv.getSchema("schemas.json#/$defs/OrderStatus")!;
  assert.equal(statusCheck("ACCEPTED"), true, "OrderStatus schema must support ACCEPTED.");

  return {
    version: openapi.info.version,
    schemasCount: defNames.length,
    fixturesCount: Object.keys(fixtures).length,
    operationsCount: operationsById.size,
    mcpToolsCount: mcp.tools.length,
  };
}

if (import.meta.main) {
  const summary = checkContracts();
  console.log(JSON.stringify(summary));
}
