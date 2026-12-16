import type { Clock } from '../shared/clock/clock.types';
import type { Config } from '../config/config.types';
import { sign, verify } from 'hono/jwt';
import * as v from 'valibot';
import { getServerBaseUrl } from '../config/config.models';
import { systemClock } from '../shared/clock/clock';
import { deriveKeyWithHkdf } from '../shared/crypto/key-derivation';
import { generateId } from '../shared/random/ids';
import { mcpCredentialSchema } from './mcp.credentials';

const SIGNED_TOKEN_ALGORITHM = 'HS256';

// Claims every signed URL token carries. Each kind of URL adds its own claims on top.
export const signedTokenBaseEntries = {
  jti: v.string(),
  userId: v.string(),
  organizationId: v.string(),
  // The API key or OAuth grant the URL was requested with, so revoking it also disables the URL
  credential: mcpCredentialSchema,
  iat: v.number(),
  exp: v.number(),
};

// A dedicated key per kind of URL, derived from the auth secret, so tokens cannot be used for anything else
function getSigningKey({ authSecret, hkdfInfo }: { authSecret: string; hkdfInfo: string }) {
  return deriveKeyWithHkdf({ key: authSecret, info: hkdfInfo });
}

export async function issueSignedToken({
  claims,
  jtiPrefix,
  ttlSeconds,
  hkdfInfo,
  authSecret,
  clock = systemClock,
}: {
  claims: Record<string, unknown>;
  jtiPrefix: string;
  ttlSeconds: number;
  hkdfInfo: string;
  authSecret: string;
  clock?: Clock;
}) {
  const iat = Math.floor(clock.now().epochMilliseconds / 1000);
  const exp = iat + ttlSeconds;

  const token = await sign(
    { jti: generateId({ prefix: jtiPrefix }), ...claims, iat, exp },
    getSigningKey({ authSecret, hkdfInfo }),
    SIGNED_TOKEN_ALGORITHM,
  );

  return { token, expiresAt: Temporal.Instant.fromEpochMilliseconds(exp * 1000) };
}

// Undefined for a missing, malformed, tampered or expired token.
// Expiry is checked against the injected clock rather than by hono, so it stays deterministic in tests.
export async function verifySignedToken<Schema extends v.GenericSchema<unknown, { exp: number }>>({
  token,
  schema,
  hkdfInfo,
  authSecret,
  clock = systemClock,
}: {
  token: string | undefined;
  schema: Schema;
  hkdfInfo: string;
  authSecret: string;
  clock?: Clock;
}): Promise<{ payload: v.InferOutput<Schema> | undefined }> {
  if (token === undefined || token === '') {
    return { payload: undefined };
  }

  try {
    const decoded = await verify(token, getSigningKey({ authSecret, hkdfInfo }), {
      alg: SIGNED_TOKEN_ALGORITHM,
      exp: false,
      iat: false,
      nbf: false,
    });
    const result = v.safeParse(schema, decoded);

    if (!result.success || result.output.exp * 1000 <= clock.now().epochMilliseconds) {
      return { payload: undefined };
    }

    return { payload: result.output };
  } catch {
    return { payload: undefined };
  }
}

// Built from the configured base URL only, never from the request Host header
export function buildSignedUrl({
  config,
  routePath,
  token,
}: {
  config: Config;
  routePath: string;
  token: string;
}) {
  const { serverBaseUrl } = getServerBaseUrl({ config });

  return { signedUrl: `${serverBaseUrl.replace(/\/+$/, '')}${routePath}?token=${token}` };
}
