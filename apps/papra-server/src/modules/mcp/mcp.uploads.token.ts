import type { Clock } from '../shared/clock/clock.types';
import type { McpCredential } from './mcp.credentials';
import * as v from 'valibot';
import { MCP_UPLOAD_URL_TTL_SECONDS } from './mcp.constants';
import { issueSignedToken, signedTokenBaseEntries, verifySignedToken } from './mcp.signed-token';

const UPLOAD_TOKEN_HKDF_INFO = 'mcp-document-upload-url';

const uploadTokenPayloadSchema = v.object({
  ...signedTokenBaseEntries,
  fileName: v.string(),
  mimeType: v.string(),
});

export type UploadTokenPayload = v.InferOutput<typeof uploadTokenPayloadSchema>;

export async function issueUploadToken({
  userId,
  organizationId,
  fileName,
  mimeType,
  credential,
  authSecret,
  clock,
}: {
  userId: string;
  organizationId: string;
  fileName: string;
  mimeType: string;
  credential: McpCredential;
  authSecret: string;
  clock?: Clock;
}) {
  return issueSignedToken({
    claims: { userId, organizationId, fileName, mimeType, credential },
    jtiPrefix: 'upl',
    ttlSeconds: MCP_UPLOAD_URL_TTL_SECONDS,
    hkdfInfo: UPLOAD_TOKEN_HKDF_INFO,
    authSecret,
    clock,
  });
}

export async function verifyUploadToken({
  token,
  authSecret,
  clock,
}: {
  token: string | undefined;
  authSecret: string;
  clock?: Clock;
}) {
  return verifySignedToken({
    token,
    schema: uploadTokenPayloadSchema,
    hkdfInfo: UPLOAD_TOKEN_HKDF_INFO,
    authSecret,
    clock,
  });
}
