import fixtures from "../../contracts/fixtures.json" with { type: "json" };
import type { AuthContext } from "../src/tools.ts";

const commerceScope = "commerce";

export function authenticateFixtureBearer(
  authorization: string | undefined,
  requestId: string,
): AuthContext | null {
  const bearer = authorization?.match(/^Bearer +([^\s]+)$/i);
  if (bearer?.[1] !== fixtures.Token.access_token) {
    return null;
  }

  return {
    user_id: fixtures.Account.user_id,
    scope: commerceScope,
    request_id: requestId,
  };
}

const responses = new Map<string, keyof typeof fixtures>([
  ["searchRestaurants", "SearchResult"],
  ["getMenu", "MenuResult"],
  ["editCart", "Cart"],
  ["viewCart", "Cart"],
  ["previewOrder", "Preview"],
  ["placeOrder", "Order"],
  ["trackOrder", "Order"],
  ["cancelOrder", "Order"],
]);

export function readCommerceFixture(operationId: string) {
  const fixture = responses.get(operationId);
  return fixture === undefined ? undefined : structuredClone(fixtures[fixture]);
}
