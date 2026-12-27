import type { Request, RequestHandler, Response } from "express";
import type { AuthContext } from "./auth.js";
import type { AppDependencies } from "./index.js";
import { recommendMealTime } from "./meal-time.js";
import { createProfiles } from "./profile.js";

type Authenticate = (request: Request, response: Response) => Promise<AuthContext>;

export function createMealTimeHandler(
  { database, clock }: AppDependencies,
  authenticate: Authenticate,
): RequestHandler {
  const profiles = createProfiles(database);

  return async (request, response) => {
    response.set("Cache-Control", "no-store");
    const { user_id } = await authenticate(request, response);
    const profile = await profiles.get(user_id);
    response.json(await recommendMealTime(database, profile, clock()));
  };
}
