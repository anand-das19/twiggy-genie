import { readSearchDiagnostics, searchDiagnosticsKey, type SearchDiagnostics } from "./search-diagnostics.ts";
export type { SearchDiagnostics } from "./search-diagnostics.ts";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { CallToolResultSchema } from "@modelcontextprotocol/sdk/types.js";
import contract from "../../contracts/mcp.json" with { type: "json" };
import type { ToolPayloads } from "../dist/types/contracts.ts";
import { createToolServer, validateErrorBody, type AuthContext, type CommerceService, type ErrorBody } from "./tools.ts";

export type ToolOutput<Name extends keyof ToolPayloads> = ToolPayloads[Name]["output"] &
  (Name extends "search_restaurants" ? { diagnostics?: SearchDiagnostics } : unknown);

export interface ToolClient {
  call<Name extends keyof ToolPayloads>(name: Name, input: ToolPayloads[Name]["input"]): Promise<ToolOutput<Name>>;
  close(): Promise<void>;
}

export class ToolCallError extends Error {
  readonly error: ErrorBody["error"];

  constructor(error: ErrorBody["error"]) {
    super(error.message);
    this.name = "ToolCallError";
    this.error = error;
  }
}

export function createLocalClientFactory(commerce: CommerceService) {
  return async function openToolClient(auth: AuthContext): Promise<ToolClient> {
    const server = createToolServer(commerce, auth);
    const client = new Client({ name: "twiggy-genie-local", version: contract.version });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    let teardown: Promise<void> | undefined;

    async function closeConnection() {
      try {
        await client.close();
      } finally {
        await server.close();
      }
    }

    function close() {
      teardown ??= closeConnection();
      return teardown;
    }

    try {
      await server.connect(serverTransport);
      await client.connect(clientTransport);
    } catch (error) {
      await close();
      throw error;
    }

    return {
      async call<Name extends keyof ToolPayloads>(name: Name, input: ToolPayloads[Name]["input"]) {
        const result = CallToolResultSchema.parse(await client.callTool({ name, arguments: { ...input } }));
        const text = result.content[0];
        if (result.isError && text?.type === "text") {
          const body: unknown = JSON.parse(text.text);
          if (validateErrorBody(body)) {
            throw new ToolCallError(body.error);
          }
        }
        if (result.isError || !result.structuredContent) {
          throw new Error("The local tool server returned an invalid result.");
        }
        // The registry validates this result against the output schema for the requested tool.
        const diagnostics = name === "search_restaurants"
          ? readSearchDiagnostics(result._meta?.[searchDiagnosticsKey])
          : undefined;
        const output = diagnostics ? { ...result.structuredContent, diagnostics } : result.structuredContent;
        return output as unknown as ToolOutput<Name>;
      },
      close,
    };
  };
}
