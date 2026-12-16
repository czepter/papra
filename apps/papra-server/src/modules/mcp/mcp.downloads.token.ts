import type { Clock } from '../shared/clock/clock.types';
import type { McpCredential } from './mcp.credentials';
import * as v from 'valibot';
import { MCP_DOWNLOAD_URL_TTL_SECONDS } from './mcp.constants';
import { issueSignedToken, signedTokenBaseEntries, verifySignedToken } from './mcp.signed-token';

// Different from the upload one, so an upload token is never accepted as a download token and the reverse
const DOWNLOAD_TOKEN_HKDF_INFO = 'mcp-document-download-url';

const downloadTokenPayloadSchema = v.object({
  ...signedTokenBaseEntries,
  documentId: v.string(),
});

export type DownloadTokenPayload = v.InferOutput<typeof downloadTokenPayloadSchema>;

export async function issueDownloadToken({
  userId,
  organizationId,
  documentId,
  credential,
  authSecret,
  clock,
}: {
  userId: string;
  organizationId: string;
  documentId: string;
  credential: McpCredential;
  authSecret: string;
  clock?: Clock;
}) {
  return issueSignedToken({
    claims: { userId, organizationId, documentId, credential },
    jtiPrefix: 'dwl',
    ttlSeconds: MCP_DOWNLOAD_URL_TTL_SECONDS,
    hkdfInfo: DOWNLOAD_TOKEN_HKDF_INFO,
    authSecret,
    clock,
  });
}

export async function verifyDownloadToken({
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
    schema: downloadTokenPayloadSchema,
    hkdfInfo: DOWNLOAD_TOKEN_HKDF_INFO,
    authSecret,
    clock,
  });
}
