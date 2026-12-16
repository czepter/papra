import type { AuthInfo } from '@modelcontextprotocol/sdk/server/auth/types.js';
import type { ApiKeyPermissions } from '../api-keys/api-keys.types';
import type { Database } from '../app/database/database.types';
import * as v from 'valibot';
import { createApiKeysRepository } from '../api-keys/api-keys.repository';
import { isOauthGrantActive } from './mcp.oauth';

// The API key or OAuth grant a signed URL was requested with
export const mcpCredentialSchema = v.variant('type', [
  v.object({ type: v.literal('api-key'), apiKeyId: v.string() }),
  v.object({ type: v.literal('oauth'), clientId: v.string() }),
]);

export type McpCredential = v.InferOutput<typeof mcpCredentialSchema>;

export function getMcpCredentialFromAuthInfo({ authInfo }: { authInfo: AuthInfo }): McpCredential {
  const apiKeyId = authInfo.extra?.apiKeyId;

  return typeof apiKeyId === 'string'
    ? { type: 'api-key', apiKeyId }
    : { type: 'oauth', clientId: authInfo.clientId };
}

// Checked again when a signed URL is used: access may have been revoked since it was issued
export async function isMcpCredentialActive({
  credential,
  requiredPermission,
  userId,
  issuedAt,
  db,
}: {
  credential: McpCredential;
  requiredPermission: ApiKeyPermissions;
  userId: string;
  issuedAt: number;
  db: Database;
}) {
  if (credential.type === 'oauth') {
    return isOauthGrantActive({ db, userId, clientId: credential.clientId, issuedAt });
  }

  const { apiKey } = await createApiKeysRepository({ db }).getUserApiKeyById({
    apiKeyId: credential.apiKeyId,
    userId,
  });

  return apiKey?.permissions.includes(requiredPermission) === true;
}
