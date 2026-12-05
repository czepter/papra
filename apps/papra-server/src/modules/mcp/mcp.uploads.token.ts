import type { Clock } from '../shared/clock/clock.types';
import { sign, verify } from 'hono/jwt';
import * as v from 'valibot';
import { systemClock } from '../shared/clock/clock';
import { deriveKeyWithHkdf } from '../shared/crypto/key-derivation';
import { generateId } from '../shared/random/ids';
import { MCP_UPLOAD_URL_TTL_SECONDS } from './mcp.constants';

const UPLOAD_TOKEN_HKDF_INFO = 'mcp-document-upload-url';
const UPLOAD_TOKEN_ALGORITHM = 'HS256';

// The API key or OAuth grant the URL was requested with, so revoking it also disables the URL
const uploadCredentialSchema = v.variant('type', [
  v.object({ type: v.literal('api-key'), apiKeyId: v.string() }),
  v.object({ type: v.literal('oauth'), clientId: v.string() }),
]);

const uploadTokenPayloadSchema = v.object({
  jti: v.string(),
  userId: v.string(),
  organizationId: v.string(),
  fileName: v.string(),
  mimeType: v.string(),
  credential: uploadCredentialSchema,
  iat: v.number(),
  exp: v.number(),
});

export type UploadCredential = v.InferOutput<typeof uploadCredentialSchema>;
export type UploadTokenPayload = v.InferOutput<typeof uploadTokenPayloadSchema>;

// A dedicated key derived from the auth secret, so upload tokens cannot be used for anything else
function getSigningKey({ authSecret }: { authSecret: string }) {
  return deriveKeyWithHkdf({ key: authSecret, info: UPLOAD_TOKEN_HKDF_INFO });
}

export async function issueUploadToken({
  userId,
  organizationId,
  fileName,
  mimeType,
  credential,
  authSecret,
  clock = systemClock,
}: {
  userId: string;
  organizationId: string;
  fileName: string;
  mimeType: string;
  credential: UploadCredential;
  authSecret: string;
  clock?: Clock;
}) {
  const iat = Math.floor(clock.now().epochMilliseconds / 1000);
  const exp = iat + MCP_UPLOAD_URL_TTL_SECONDS;

  const token = await sign(
    {
      jti: generateId({ prefix: 'upl' }),
      userId,
      organizationId,
      fileName,
      mimeType,
      credential,
      iat,
      exp,
    },
    getSigningKey({ authSecret }),
    UPLOAD_TOKEN_ALGORITHM,
  );

  return { token, expiresAt: Temporal.Instant.fromEpochMilliseconds(exp * 1000) };
}

// Undefined for a missing, malformed, tampered or expired token.
// Expiry is checked against the injected clock rather than by hono, so it stays deterministic in tests.
export async function verifyUploadToken({
  token,
  authSecret,
  clock = systemClock,
}: {
  token: string | undefined;
  authSecret: string;
  clock?: Clock;
}): Promise<{ payload: UploadTokenPayload | undefined }> {
  if (token === undefined || token === '') {
    return { payload: undefined };
  }

  try {
    const decoded = await verify(token, getSigningKey({ authSecret }), {
      alg: UPLOAD_TOKEN_ALGORITHM,
      exp: false,
      iat: false,
      nbf: false,
    });
    const result = v.safeParse(uploadTokenPayloadSchema, decoded);

    if (!result.success || result.output.exp * 1000 <= clock.now().epochMilliseconds) {
      return { payload: undefined };
    }

    return { payload: result.output };
  } catch {
    return { payload: undefined };
  }
}
