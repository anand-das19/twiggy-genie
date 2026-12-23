import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import { MIMEType } from "node:util";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { ErrorCode, SUPPORTED_PROTOCOL_VERSIONS } from "@modelcontextprotocol/sdk/types.js";
import { Router, json, type Request, type Response } from "express";
import contract from "../../contracts/mcp.json" with { type: "json" };
import { createLocalClientFactory } from "./local-client.ts";
import { createToolServer, validateErrorBody, type AuthContext, type CommerceService, type ErrorBody } from "./tools.ts";

export interface McpOptions {
  commerce: CommerceService;
  authenticateBearer(
    token: string,
    scope: "commerce",
    requestId: string,
  ): AuthContext | ErrorBody | null | Promise<AuthContext | ErrorBody | null>;
  allowedOrigins: readonly string[];
}

const accept = "application/json, text/event-stream";
const parseJson = json({
  limit: "16kb",
  strict: false,
  inflate: false,
  verify: (_request, _response, body) => {
    if (!isUtf8(body)) {
      throw new Error("The request body is not UTF-8.");
    }
  },
});

function isUtf8Json(value: string | undefined) {
  try {
    const type = new MIMEType(value ?? "");
    const charset = type.params.get("charset");
    return type.essence === "application/json" && (charset === null || charset.toLowerCase() === "utf-8");
  } catch {
    return false;
  }
}

function protocolError(response: Response, status: number, code: number, message: string) {
  response.status(status).json({ jsonrpc: "2.0", id: null, error: { code, message } });
}

function requestBody(request: Request, response: Response): Promise<unknown> {
  return new Promise((resolve, reject) => {
    parseJson(request, response, (error?: unknown) => {
      if (error) {
        reject(error);
      } else {
        resolve(request.body);
      }
    });
  });
}

function sendBodyError(response: Response, error: unknown) {
  const type = typeof error === "object" && error !== null && "type" in error ? error.type : undefined;
  switch (type) {
    case "entity.too.large":
      protocolError(response, 413, -32000, "The JSON body exceeds 16 KiB.");
      break;
    case "encoding.unsupported":
    case "charset.unsupported":
      protocolError(response, 415, -32000, "Send an uncompressed UTF-8 JSON body.");
      break;
    default:
      protocolError(response, 400, ErrorCode.ParseError, "The request body is not valid JSON.");
  }
}

export function createMcp({ commerce, authenticateBearer, allowedOrigins }: McpOptions) {
  const router = Router({ caseSensitive: true, strict: true });
  const origins = new Set(allowedOrigins);

  router.all(contract.transport.path, async (request, response) => {
    const requestId = response.get("X-Request-Id") ?? randomUUID();
    response.set("X-Request-Id", requestId);

    function accessError(status: number, code: ErrorBody["error"]["code"], message: string) {
      if (status === 401) {
        response.set("WWW-Authenticate", "Bearer");
      }
      response.status(status).json({ error: { code, message, request_id: requestId } });
    }

    function bearerError(code: unknown) {
      switch (code) {
        case "UNAUTHENTICATED":
          return accessError(401, "UNAUTHENTICATED", "Supply a valid bearer token.");
        case "FORBIDDEN":
          return accessError(403, "FORBIDDEN", "The token cannot use this endpoint.");
        case "UNAVAILABLE":
          return accessError(503, "UNAVAILABLE", "The service could not check the bearer token.");
        case "RATE_LIMITED":
          return accessError(429, "RATE_LIMITED", "Too many requests. Try again later.");
        default:
          return accessError(500, "INTERNAL", "The service could not check the bearer token.");
      }
    }

    const origin = request.get("Origin");
    if (origin !== undefined && !origins.has(origin)) {
      return accessError(403, "FORBIDDEN", "The request origin is not allowed.");
    }
    if (request.method !== "POST") {
      response.set("Allow", "POST");
      return protocolError(response, 405, -32000, "Use POST for this MCP endpoint.");
    }

    const authorization = request.headersDistinct.authorization;
    const token = authorization?.length === 1
      ? /^Bearer +([A-Za-z0-9._~+\/-]+=*)$/i.exec(authorization[0])?.[1]
      : undefined;
    if (!token) {
      return accessError(401, "UNAUTHENTICATED", "Supply a valid bearer token.");
    }

    let auth: Awaited<ReturnType<McpOptions["authenticateBearer"]>>;
    try {
      auth = await authenticateBearer(token, "commerce", requestId);
    } catch (error) {
      if (validateErrorBody(error)) {
        return bearerError(error.error.code);
      }
      const code = error instanceof Error && "code" in error ? error.code : undefined;
      return bearerError(code);
    }
    if (auth === null) {
      return bearerError("UNAUTHENTICATED");
    }
    if ("error" in auth) {
      return bearerError(auth.error.code);
    }
    if (auth.scope !== "commerce" && auth.scope !== "eval") {
      return accessError(403, "FORBIDDEN", "The token cannot use this endpoint.");
    }

    const mediaTypes = request.accepts().map((type) => type.toLowerCase());
    if (!mediaTypes.includes("application/json") || !mediaTypes.includes("text/event-stream")) {
      return protocolError(response, 406, -32000, "Accept both application/json and text/event-stream.");
    }
    if (!isUtf8Json(request.get("Content-Type"))) {
      return protocolError(response, 415, -32000, "Use application/json with UTF-8.");
    }
    const version = request.get("MCP-Protocol-Version");
    if (version !== undefined && !SUPPORTED_PROTOCOL_VERSIONS.includes(version)) {
      return protocolError(response, 400, -32000, "The MCP protocol version is not supported.");
    }

    let body: unknown;
    try {
      body = await requestBody(request, response);
    } catch (error) {
      return sendBodyError(response, error);
    }
    if (body === undefined) {
      return protocolError(response, 400, ErrorCode.ParseError, "Send a JSON-RPC message.");
    }
    if (Array.isArray(body)) {
      return protocolError(response, 400, ErrorCode.InvalidRequest, "Send one JSON-RPC message per request.");
    }

    // The SDK checks the media type names with a case-sensitive match.
    request.headers.accept = accept;
    const server = createToolServer(commerce, { ...auth, request_id: requestId });
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch {
      if (!response.headersSent) {
        protocolError(response, 500, ErrorCode.InternalError, "The MCP service could not complete the request.");
      } else if (!response.writableEnded) {
        response.destroy();
      }
    } finally {
      await server.close();
    }
  });

  return { router, openToolClient: createLocalClientFactory(commerce) };
}
