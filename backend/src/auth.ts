import { createHash, randomBytes, randomUUID, scrypt, timingSafeEqual } from "node:crypto";
import { ApiError } from "./errors.js";
import type { AppDependencies } from "./index.js";
import { profileColumns, profileValues, type Profile } from "./profile.js";

type Scope = "browser" | "commerce" | "eval";
type BearerScope = Exclude<Scope, "browser">;

export interface AuthContext {
  user_id: string;
  scope: Scope;
  request_id: string;
}

export interface Credentials {
  email: string;
  password: string;
}

export const browserSessionMs = 24 * 60 * 60 * 1000;

const tokenLifetimeMs: Record<Scope, number> = {
  browser: browserSessionMs,
  commerce: 60 * 60 * 1000,
  eval: 30 * 60 * 1000,
};
const scryptOptions = { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 };
const tokenPattern = /^[\w-]{43}$/;

export function hashToken(token: string): Buffer {
  return createHash("sha256").update(token).digest();
}

function createToken(scope: Scope, now: Date) {
  const raw = randomBytes(32).toString("base64url");
  return { raw, hash: hashToken(raw), expires: new Date(now.getTime() + tokenLifetimeMs[scope]) };
}

function tokenPayload(token: ReturnType<typeof createToken>) {
  return { access_token: token.raw, token_type: "Bearer", expires_at: token.expires.toISOString() };
}

export function createRateLimiter(clock: AppDependencies["clock"], maxAttempts: number) {
  const attempts = new Map<string, number>();
  let windowStart: number | undefined;

  return (key: string): void => {
    const now = clock().getTime();
    if (windowStart === undefined || now - windowStart >= 15 * 60 * 1000) {
      attempts.clear();
      windowStart = now;
    }
    const count = attempts.get(key);
    if ((count === undefined && attempts.size >= 4096) || (count ?? 0) >= maxAttempts) {
      throw new ApiError("RATE_LIMITED");
    }
    attempts.set(key, (count ?? 0) + 1);
  };
}

export function createAuth({ clock, database }: AppDependencies) {
  let passwordChecks = 0;
  const dummySalt = randomBytes(16);
  const dummyHash = Buffer.alloc(64);
  const limitLoginAccount = createRateLimiter(clock, 8);

  async function passwordHash(password: string, salt: Buffer): Promise<Buffer> {
    if (passwordChecks >= 2) throw new ApiError("RATE_LIMITED");
    passwordChecks += 1;
    try {
      return await new Promise<Buffer>((resolve, reject) => {
        scrypt(password, salt, 64, scryptOptions, (error, hash) => {
          if (error) reject(error);
          else resolve(hash);
        });
      });
    } finally {
      passwordChecks -= 1;
    }
  }

  async function authenticate(token: string | undefined, scopes: Scope[], requestId: string): Promise<AuthContext> {
    if (!token || !tokenPattern.test(token)) throw new ApiError("UNAUTHENTICATED");
    const { rows: [account] } = await database.query<{ user_id: string; scope: Scope }>(`
      SELECT user_id, scope FROM user_tokens
      WHERE token_hash = $1 AND scope = ANY($2::text[]) AND expires_at > $3
    `, [hashToken(token), scopes, clock()]);
    if (!account) throw new ApiError("UNAUTHENTICATED");
    return { ...account, request_id: requestId };
  }

  return {
    async signup(credentials: Credentials) {
      const salt = randomBytes(16);
      const hash = await passwordHash(credentials.password, salt);
      const token = createToken("browser", clock());
      const { rows: [account] } = await database.query<{ user_id: string }>(`
        WITH account AS (
          INSERT INTO users (email, password_hash, password_salt) VALUES ($1, $2, $3)
          ON CONFLICT (email) DO NOTHING RETURNING user_id
        )
        INSERT INTO user_tokens (user_id, token_hash, scope, expires_at)
        SELECT user_id, $4, 'browser', $5 FROM account RETURNING user_id
      `, [credentials.email.toLowerCase(), hash, salt, token.hash, token.expires]);
      if (!account) throw new ApiError("CONFLICT", "The account could not be created.");
      return { account, token: token.raw };
    },

    async login(credentials: Credentials) {
      const email = credentials.email.toLowerCase();
      limitLoginAccount(email);
      const { rows: [account] } = await database.query<{
        user_id: string; password_hash: Buffer; password_salt: Buffer;
      }>("SELECT user_id, password_hash, password_salt FROM users WHERE email = $1", [email]);
      const hash = await passwordHash(credentials.password, account?.password_salt ?? dummySalt);
      if (!timingSafeEqual(hash, account?.password_hash ?? dummyHash) || !account) {
        throw new ApiError("UNAUTHENTICATED");
      }
      const token = createToken("browser", clock());
      await database.query(`
        INSERT INTO user_tokens (user_id, token_hash, scope, expires_at) VALUES ($1, $2, 'browser', $3)
      `, [account.user_id, token.hash, token.expires]);
      return { account: { user_id: account.user_id }, token: token.raw };
    },

    authenticateBrowser(token: string | undefined, requestId: string) {
      return authenticate(token, ["browser"], requestId);
    },

    authenticateBearer(token: string | undefined, scope: BearerScope, requestId: string = randomUUID()) {
      return authenticate(token, scope === "eval" ? ["eval"] : ["commerce", "eval"], requestId);
    },

    async logout(userId: string, token: string) {
      await database.query(`
        DELETE FROM user_tokens WHERE user_id = $1 AND token_hash = $2 AND scope = 'browser'
      `, [userId, hashToken(token)]);
    },

    async issueMcpToken(userId: string) {
      const token = createToken("commerce", clock());
      await database.query(`
        INSERT INTO user_tokens (user_id, token_hash, scope, expires_at) VALUES ($1, $2, 'commerce', $3)
      `, [userId, token.hash, token.expires]);
      return tokenPayload(token);
    },

    async issueEvalToken(profile: Profile) {
      const token = createToken("eval", clock());
      await database.query(`
        WITH account AS (
          INSERT INTO users DEFAULT VALUES RETURNING user_id
        ), saved_profile AS (
          INSERT INTO profiles (user_id, ${profileColumns})
          SELECT user_id, $1, $2, $3, $4, $5, $6, $7 FROM account RETURNING user_id
        )
        INSERT INTO user_tokens (user_id, token_hash, scope, expires_at)
        SELECT user_id, $8, 'eval', $9 FROM saved_profile
      `, [...profileValues(profile), token.hash, token.expires]);
      return { token: token.raw };
    },
  };
}
