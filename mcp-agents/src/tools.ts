import { readSearchDiagnostics, searchDiagnosticsKey, type SearchDiagnostics } from "./search-diagnostics.ts";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { Ajv2020 } from "ajv/dist/2020.js";
import { fullFormats } from "ajv-formats/dist/formats.js";
import contract from "../../contracts/mcp.json" with { type: "json" };
import schemas from "../../contracts/schemas.json" with { type: "json" };
import type { Payloads } from "../dist/types/contracts.ts";

const commerceOperations = [
  "searchRestaurants",
  "getMenu",
  "editCart",
  "viewCart",
  "previewOrder",
  "placeOrder",
  "trackOrder",
  "cancelOrder",
] as const;

export type CommerceOperation = (typeof commerceOperations)[number];

export interface AuthContext {
  readonly user_id: string;
  readonly scope: "browser" | "commerce" | "eval";
  readonly request_id: string;
}

export interface CommerceService {
  searchWithDiagnostics?(auth: AuthContext, input: Record<string, unknown>):
    { matches: unknown; diagnostics?: unknown } | Promise<{ matches: unknown; diagnostics?: unknown }>;
  execute(operationId: CommerceOperation, auth: AuthContext, input: Record<string, unknown>): unknown;
}

export type ErrorBody = Payloads["Error"];

const definitions: Readonly<Record<string, unknown>> = schemas.$defs;
const referencePrefix = "#/$defs/";
const ajv = new Ajv2020({ strict: true, ownProperties: true });
for (const [name, format] of Object.entries(fullFormats)) {
  ajv.addFormat(name, format);
}

function inlineReferences(value: unknown, references: readonly string[]): unknown {
  if (Array.isArray(value)) {
    return value.map((entry) => inlineReferences(entry, references));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  if ("$ref" in value) {
    const reference = value.$ref;
    if (typeof reference !== "string" || Object.keys(value).length !== 1) {
      throw new Error("Expected a standalone schema reference.");
    }
    return resolveReference(reference, references);
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, entry]) => [key, inlineReferences(entry, references)]),
  );
}

function resolveReference(reference: string, references: readonly string[]): unknown {
  const name = reference.slice(referencePrefix.length);
  if (!reference.startsWith(referencePrefix) || !Object.hasOwn(definitions, name)) {
    throw new Error(`Unknown shared schema reference: ${reference}`);
  }
  if (references.includes(name)) {
    throw new Error(`Circular shared schema reference: ${reference}`);
  }
  return inlineReferences(definitions[name], [...references, name]);
}

function compileToolSchema(reference: string) {
  if (!reference.startsWith("./schemas.json#")) {
    throw new Error(`Expected a tool schema in schemas.json: ${reference}`);
  }

  const schema = resolveReference(reference.slice("./schemas.json".length), []);
  if (typeof schema !== "object" || schema === null || !("type" in schema) || schema.type !== "object") {
    throw new Error(`Expected an object schema: ${reference}`);
  }
  return {
    schema: { ...schema, type: "object" as const },
    validate: ajv.compile<Record<string, unknown>>(schema),
  };
}

const toolSchemas = new Map<string, ReturnType<typeof compileToolSchema>>();
function getToolSchema(reference: string) {
  const cached = toolSchemas.get(reference);
  if (cached) {
    return cached;
  }
  const compiled = compileToolSchema(reference);
  toolSchemas.set(reference, compiled);
  return compiled;
}

function isCommerceOperation(value: string): value is CommerceOperation {
  return (commerceOperations as readonly string[]).includes(value);
}

const tools = new Map(contract.tools.map((entry) => {
  if (!isCommerceOperation(entry.operation_id)) {
    throw new Error(`Unsupported commerce operation: ${entry.operation_id}`);
  }
  const input = getToolSchema(entry.input_schema);
  const output = getToolSchema(entry.output_schema);
  const definition: Tool = {
    name: entry.name,
    description: entry.description,
    annotations: entry.annotations,
    inputSchema: input.schema,
    outputSchema: output.schema,
  };
  return [entry.name, { definition, operationId: entry.operation_id, input, output }];
}));
export const validateErrorBody = ajv.compile<ErrorBody>(schemas.$defs.Error);

export function createToolServer(commerce: CommerceService, auth: AuthContext): Server {
  const caller = Object.freeze({ ...auth });
  const server = new Server(
    { name: "twiggy-genie", version: contract.version },
    { capabilities: { tools: {} } },
  );

  function failure(code: ErrorBody["error"]["code"], message: string): CallToolResult {
    const body: ErrorBody = { error: { code, message, request_id: caller.request_id } };
    return { isError: true, content: [{ type: "text", text: JSON.stringify(body) }] };
  }

  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: Array.from(tools.values(), ({ definition }) => structuredClone(definition)),
  }));

  server.setRequestHandler(CallToolRequestSchema, async ({ params }): Promise<CallToolResult> => {
    const tool = tools.get(params.name);
    if (!tool) {
      throw new McpError(ErrorCode.InvalidParams, "Unknown tool.");
    }

    const input = params.arguments ?? {};
    if (!tool.input.validate(input)) {
      return failure("VALIDATION", "The tool arguments do not match the input schema.");
    }

    let output: unknown;
    let diagnostics: SearchDiagnostics | undefined;
    try {
      if (params.name === "search_restaurants" && commerce.searchWithDiagnostics) {
        const result = await commerce.searchWithDiagnostics(caller, input);
        output = { matches: result.matches };
        diagnostics = readSearchDiagnostics(result.diagnostics);
      } else {
        output = await commerce.execute(tool.operationId, caller, input);
      }
    } catch (error) {
      if (validateErrorBody(error)) {
        return failure(error.error.code, error.error.message);
      }
      if (error instanceof Error && "code" in error && typeof error.code === "string") {
        const candidate = {
          error: { code: error.code, message: error.message, request_id: caller.request_id },
        };
        if (validateErrorBody(candidate) && candidate.error.code !== "INTERNAL") {
          return failure(candidate.error.code, candidate.error.message);
        }
      }
      return failure("INTERNAL", "The commerce operation failed.");
    }

    if (validateErrorBody(output)) {
      return failure(output.error.code, output.error.message);
    }
    if (!tool.output.validate(output)) {
      return failure("INTERNAL", "The commerce response does not match the output schema.");
    }
    return {
      structuredContent: output,
      ...(diagnostics && { _meta: { [searchDiagnosticsKey]: diagnostics } }),
      content: [{ type: "text", text: JSON.stringify(output) }],
    };
  });

  return server;
}
