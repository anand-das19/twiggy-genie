import type { Request, RequestHandler, Response } from "express";
import type { AuthContext } from "./auth.js";
import { ApiError } from "./errors.js";
import type { Payloads } from "./payloads.js";

interface OrderEvent {
  version: 1;
  order_id: string;
  status: Payloads["OrderStatus"];
  status_at: string;
}

interface OrderEventDependencies {
  authenticate: (request: Request, response: Response) => Promise<AuthContext>;
  trackOrder: (context: AuthContext, input: Payloads["OrderRef"]) => Promise<Payloads["Order"]>;
  pollIntervalMs?: number;
  heartbeatIntervalMs?: number;
}

function currentEvent(order: Payloads["Order"]): OrderEvent {
  const entry = order.timeline.at(-1);
  if (!entry || entry.status !== order.status) throw new ApiError("INTERNAL");
  return { version: 1, order_id: order.order_id, status: entry.status, status_at: entry.at };
}

export function createOrderEventsHandler({
  authenticate, trackOrder, pollIntervalMs = 5_000, heartbeatIntervalMs = 15_000,
}: OrderEventDependencies): RequestHandler<{ order_id: string }> {
  return async (request, response, next) => {
    const input = { order_id: request.params.order_id };
    let closed = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let lastWrite = performance.now();
    const sent = new Set<string>();

    function cleanup() {
      closed = true;
      clearTimeout(timer);
      response.off("close", cleanup);
      response.off("finish", cleanup);
    }

    function end() {
      cleanup();
      response.end();
    }

    function write(frame: string) {
      lastWrite = performance.now();
      if (!response.write(frame)) {
        // Close slow connections before further writes can accumulate.
        cleanup();
        response.destroy();
      }
    }

    function publish(name: "order.snapshot" | "order.updated", event: OrderEvent) {
      const key = `${event.status}:${event.status_at}`;
      if (!sent.has(key)) {
        sent.add(key);
        write(`event: ${name}\ndata: ${JSON.stringify(event)}\n\n`);
      }
      if (!closed && (event.status === "DELIVERED" || event.status === "CANCELLED")) end();
    }

    response.once("close", cleanup);
    response.once("finish", cleanup);
    try {
      const initialContext = await authenticate(request, response);
      if (closed) return;
      const snapshot = currentEvent(await trackOrder(initialContext, input));
      if (closed) return;

      response.status(200).set({
        "Content-Type": "text/event-stream; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      });
      response.flushHeaders();
      publish("order.snapshot", snapshot);
      schedule();

      function schedule() {
        if (!closed) timer = setTimeout(() => void poll(), pollIntervalMs);
      }

      async function poll() {
        if (closed) return;
        try {
          const context = await authenticate(request, response);
          if (closed) return;
          if (context.user_id !== initialContext.user_id || context.scope !== initialContext.scope) {
            end();
            return;
          }
          const event = currentEvent(await trackOrder(context, input));
          if (closed) return;
          publish("order.updated", event);
          if (!closed && performance.now() - lastWrite >= heartbeatIntervalMs) write(": heartbeat\n\n");
          schedule();
        } catch {
          if (!closed) end();
        }
      }
    } catch (error) {
      if (!closed) {
        cleanup();
        if (response.headersSent) response.destroy();
        else next(error);
      }
    }
  };
}
