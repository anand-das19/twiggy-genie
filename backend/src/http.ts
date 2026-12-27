import { isUtf8 } from "node:buffer";
import { randomUUID } from "node:crypto";
import express, { type CookieOptions, type ErrorRequestHandler, type Request, type Response } from "express";
import { browserSessionMs, createAuth, createRateLimiter, type AuthContext, type Credentials } from "./auth.js";
import { createCommerce, type CommerceOperation } from "./commerce.js";
import { ApiError, isApiErrorCode } from "./errors.js";
import type { AppDependencies } from "./index.js";
import type { Payloads } from "./payloads.js";
import { createProfiles, type Profile } from "./profile.js";
import { createReadinessCheck } from "./readiness.js";
import { createMealTimeHandler } from "./meal-time-http.js";
import { createOrderEventsHandler } from "./order-events.js";
import { getValidator, type SchemaName } from "./schemas.js";

export interface HttpConfig {
  publicOrigin?: string;
  production?: boolean;
  evalEnabled?: boolean;
  logError?: (event: { request_id: string; code: string }) => void;
  runTurn?: (auth: AuthContext, turn: Payloads["ChatTurn"]) => Promise<Payloads["ChatResult"]>;
}

interface HttpServices {
  auth: ReturnType<typeof createAuth>;
  commerce: ReturnType<typeof createCommerce>;
  isReady: () => Promise<boolean>;
}

const sessionCookie = "twiggy_session";

const demoAddresses = {
  Bengaluru: { address: "Demo address, Bengaluru", lat: 13.041, lng: 77.612 },
  Mumbai: { address: "Demo address, Mumbai", lat: 19.076, lng: 72.8777 },
  Delhi: { address: "Demo address, Delhi", lat: 28.6139, lng: 77.209 },
  Hyderabad: { address: "Demo address, Hyderabad", lat: 17.385, lng: 78.4867 },
  Chennai: { address: "Demo address, Chennai", lat: 13.0827, lng: 80.2707 },
  Pune: { address: "Demo address, Pune", lat: 18.5204, lng: 73.8567 },
} satisfies Record<Payloads["City"], Pick<Profile, "address" | "lat" | "lng">>;

function readSession(request: Request): string | undefined {
  const prefix = `${sessionCookie}=`;
  const matches = (request.get("Cookie") ?? "").split(";").map((cookie) => cookie.trim())
    .filter((cookie) => cookie.startsWith(prefix));
  return matches.length === 1 ? matches[0].slice(prefix.length) : undefined;
}

function body<T>(request: Request, schema: SchemaName): T {
  if (!getValidator(schema)(request.body)) throw new ApiError("VALIDATION");
  return request.body as T;
}

function checkEmptyBody(request: Request): void {
  if (Number(request.get("Content-Length") ?? 0) > 0 || request.get("Transfer-Encoding")) {
    throw new ApiError("VALIDATION");
  }
}

export function createHttpRouter(dependencies: AppDependencies, configuration: HttpConfig = {}, services?: HttpServices) {
  const {
    publicOrigin = process.env.PUBLIC_ORIGIN,
    production = process.env.NODE_ENV === "production",
    evalEnabled = process.env.EVAL_ENABLED === "true",
    logError = (event) => console.warn(JSON.stringify(event)),
    runTurn,
  } = configuration;
  const router = express.Router();
  const auth = services?.auth ?? createAuth(dependencies);
  const isReady = services?.isReady ?? createReadinessCheck(dependencies.database);
  const profiles = createProfiles(dependencies.database);
  const limitSignup = createRateLimiter(dependencies.clock, 20);
  const limitLogin = createRateLimiter(dependencies.clock, 60);
  const limitEval = createRateLimiter(dependencies.clock, 60);
  const cookieOptions: CookieOptions = { httpOnly: true, secure: production, sameSite: "lax", path: "/" };
  const parseJson = express.json({
    limit: 16 * 1024,
    inflate: false,
    verify: (_request, _response, buffer, encoding) => {
      if (encoding !== "utf-8" || !isUtf8(buffer)) throw new ApiError("VALIDATION");
    },
  });

  function checkOrigin(request: Request): void {
    if (!publicOrigin || request.get("Origin") !== publicOrigin) throw new ApiError("FORBIDDEN");
  }

  function authenticate(request: Request, response: Response) {
    const requestId = String(response.get("X-Request-Id"));
    const authorization = request.get("Authorization");
    if (authorization !== undefined) {
      const token = /^Bearer ([\w-]+)$/i.exec(authorization)?.[1];
      return auth.authenticateBearer(token, "commerce", requestId);
    }
    return auth.authenticateBrowser(readSession(request), requestId);
  }

  async function browserMutation(request: Request, response: Response) {
    const context = await authenticate(request, response);
    if (context.scope !== "browser") throw new ApiError("FORBIDDEN");
    checkOrigin(request);
    checkEmptyBody(request);
    return context;
  }

  router.use((_request, response, next) => {
    response.set("X-Request-Id", randomUUID());
    next();
  });
  router.use(["/api/auth", "/api/eval", "/api/profile", "/api/restaurants", "/api/cart", "/api/orders", "/api/chat", "/readyz"], (_request, response, next) => {
    response.set("Cache-Control", "no-store");
    next();
  });

  router.get("/healthz", (_request, response) => {
    response.json({ status: "ok" });
  });

  router.get("/readyz", async (_request, response) => {
    if (!await isReady()) throw new ApiError("UNAVAILABLE");
    response.json({ status: "ok" });
  });

  router.post("/api/auth/signup", parseJson, async (request, response) => {
    checkOrigin(request);
    limitSignup(request.ip ?? "unknown");
    const { account, token } = await auth.signup(body<Credentials>(request, "Credentials"));
    response.cookie(sessionCookie, token, { ...cookieOptions, maxAge: browserSessionMs }).status(201).json(account);
  });

  router.post("/api/auth/login", parseJson, async (request, response) => {
    checkOrigin(request);
    limitLogin(request.ip ?? "unknown");
    const { account, token } = await auth.login(body<Credentials>(request, "Credentials"));
    response.cookie(sessionCookie, token, { ...cookieOptions, maxAge: browserSessionMs }).json(account);
  });

  router.post("/api/auth/logout", async (request, response) => {
    const context = await browserMutation(request, response);
    const token = readSession(request);
    if (!token) throw new ApiError("UNAUTHENTICATED");
    await auth.logout(context.user_id, token);
    response.clearCookie(sessionCookie, cookieOptions).status(204).end();
  });

  router.post("/api/auth/mcp-token", async (request, response) => {
    const context = await browserMutation(request, response);
    response.status(201).json(await auth.issueMcpToken(context.user_id));
  });

  router.post("/api/eval/token", (request, _response, next) => {
    if (!evalEnabled) throw new ApiError("NOT_FOUND");
    limitEval("issuance");
    next();
  }, parseJson, async (request, response) => {
    const { city, diet, allergens, budget, budget_inr, address, lat, lng } = body<Payloads["EvalTokenRequest"]>(request, "EvalTokenRequest");
    const defaults = demoAddresses[city];
    response.status(201).json(await auth.issueEvalToken({
      city, diet, allergens,
      address: address ?? defaults.address, lat: lat ?? defaults.lat, lng: lng ?? defaults.lng,
      budget_inr: budget_inr === undefined ? budget ?? null : budget_inr,
    }));
  });

  router.get("/api/recommendations/meal-time", createMealTimeHandler(dependencies, authenticate));
  router.get("/api/profile", async (request, response) => {
    const { user_id } = await authenticate(request, response);
    response.json({ profile: await profiles.get(user_id) });
  });

  router.put("/api/profile", parseJson, async (request, response) => {
    const context = await authenticate(request, response);
    if (context.scope === "browser") checkOrigin(request);
    const profile = await profiles.put(context.user_id, body<Profile>(request, "Profile"));
    response.json({ profile });
  });

  router.post("/api/chat/turn", parseJson, async (request, response) => {
    const context = await authenticate(request, response);
    if (context.scope === "commerce") throw new ApiError("FORBIDDEN");
    if (context.scope === "browser") checkOrigin(request);
    const turn = body<Payloads["ChatTurn"]>(request, "ChatTurn");
    if (!runTurn) throw new ApiError("UNAVAILABLE");
    const result = await runTurn(context, turn);
    if (!getValidator("ChatResult")(result) || result.turn_id !== turn.turn_id ||
        (turn.chat_id && result.chat_id.toLowerCase() !== turn.chat_id.toLowerCase())) throw new ApiError("INTERNAL");
    response.json(result);
  });

  const commerce = services?.commerce ?? (dependencies.database.connect
    ? createCommerce({ connect: dependencies.database.connect.bind(dependencies.database), clock: dependencies.clock }) : undefined);
  if (commerce) {
    const jsonInput = (request: Request) => request.body;
    const emptyInput = (request: Request) => {
      checkEmptyBody(request);
      return {};
    };
    const orderRef = (request: Request) => ({ order_id: request.params.order_id });

    const commerceRoute = (operation: Exclude<CommerceOperation, "placeOrder">,
      input: (request: Request) => unknown, mutation = false) =>
      async (request: Request, response: Response) => {
        const context = await authenticate(request, response);
        if (mutation && context.scope === "browser") checkOrigin(request);
        response.json(await commerce.execute(operation, context, input(request)));
      };

    router.post("/api/restaurants/search", parseJson, commerceRoute("searchRestaurants", jsonInput));
    router.post("/api/restaurants/menu", parseJson, commerceRoute("getMenu", jsonInput));
    router.get("/api/cart", commerceRoute("viewCart", emptyInput));
    router.put("/api/cart/items", parseJson, commerceRoute("editCart", jsonInput, true));
    router.post("/api/orders/preview", commerceRoute("previewOrder", emptyInput, true));
    router.post("/api/orders", parseJson, async (request, response) => {
      const context = await authenticate(request, response);
      if (context.scope === "browser") checkOrigin(request);
      const { order, replayed } = await commerce.place(context, request.body);
      response.status(replayed ? 200 : 201).json(order);
    });
    router.get("/api/orders/:order_id", commerceRoute("trackOrder", orderRef));
    router.get("/api/orders/:order_id/events", createOrderEventsHandler({
      authenticate,
      trackOrder: (context, input) => commerce.execute("trackOrder", context, input),
    }));
    router.post("/api/orders/:order_id/cancel", commerceRoute("cancelOrder", (request) => {
      checkEmptyBody(request);
      return orderRef(request);
    }, true));
  }

  const handleError: ErrorRequestHandler = (error: unknown, _request, response, _next) => {
    const failure = error as { status?: number; error?: { code?: unknown } } | null;
    const status = failure?.status;
    const code = failure?.error?.code;
    const apiError = error instanceof ApiError ? error : new ApiError(
      isApiErrorCode(code) ? code : typeof status === "number" && status >= 400 && status < 500 ? "VALIDATION" : "INTERNAL",
    );
    const request_id = String(response.get("X-Request-Id"));
    logError({ request_id, code: apiError.code });
    response.status(apiError.status).json({ error: { code: apiError.code, message: apiError.message, request_id } });
  };
  router.use(handleError);

  return router;
}

export { createHttpRouter as createAuthRouter };
