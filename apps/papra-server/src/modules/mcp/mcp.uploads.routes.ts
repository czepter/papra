import type { RouteDefinitionContext } from '../app/server.types';
import type { Database } from '../app/database/database.types';
import type { UploadCredential } from './mcp.uploads.token';
import { Readable } from 'node:stream';
import * as v from 'valibot';
import { createApiKeysRepository } from '../api-keys/api-keys.repository';
import { createDocumentSizeTooLargeError } from '../documents/documents.errors';
import { formatDocumentForApi, isDocumentSizeLimitEnabled } from '../documents/documents.models';
import { createDocumentCreationUsecase } from '../documents/documents.usecases';
import { createOrganizationsRepository } from '../organizations/organizations.repository';
import { ensureUserIsInOrganization } from '../organizations/organizations.usecases';
import { createPlanEntitlementsRepository } from '../plan-entitlements/plan-entitlements.repository';
import { createPlansRepository } from '../plans/plans.repository';
import { getOrganizationPlan } from '../plans/plans.usecases';
import { getContentLengthHeader } from '../shared/headers/headers.models';
import { createSubscriptionsRepository } from '../subscriptions/subscriptions.repository';
import { MCP_UPLOAD_ROUTE_PATH } from './mcp.constants';
import {
  createMcpInvalidUploadUrlError,
  createMcpMissingUploadBodyError,
  createMcpUploadUrlAlreadyUsedError,
} from './mcp.errors';
import { isOauthGrantActive } from './mcp.oauth';
import { verifyUploadToken } from './mcp.uploads.token';

async function isUploadCredentialActive({
  credential,
  userId,
  issuedAt,
  db,
}: {
  credential: UploadCredential;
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

  return apiKey?.permissions.includes('documents:create') === true;
}

// The signed URL handed out by the create_document_upload_url tool. The signed token is the only
// authentication: the file is sent as the raw request body, no header needed.
export function registerMcpUploadRoutes({ app, ...deps }: RouteDefinitionContext) {
  const { db, config, kvStore, planEntitlementDefinitionRegistry } = deps;

  const usedUploads = kvStore.defineScope({ prefix: 'mcp-upload', schema: v.boolean() });
  // The kv store has no atomic claim, this closes the gap between concurrent requests on one URL
  const uploadsInProgress = new Set<string>();

  app.put(MCP_UPLOAD_ROUTE_PATH, async (context) => {
    const { payload } = await verifyUploadToken({
      token: context.req.query('token'),
      authSecret: config.auth.secret,
    });

    if (!payload) {
      throw createMcpInvalidUploadUrlError();
    }

    const { jti, userId, organizationId, fileName, mimeType, credential, iat, exp } = payload;

    // Checked again at upload time: access may have been revoked since the URL was issued
    if (!(await isUploadCredentialActive({ credential, userId, issuedAt: iat, db }))) {
      throw createMcpInvalidUploadUrlError();
    }

    await ensureUserIsInOrganization({
      userId,
      organizationId,
      organizationsRepository: createOrganizationsRepository({ db }),
    });

    const { body } = context.req.raw;

    if (!body) {
      throw createMcpMissingUploadBodyError();
    }

    const { organizationPlan } = await getOrganizationPlan({
      organizationId,
      plansRepository: createPlansRepository({ config }),
      subscriptionsRepository: createSubscriptionsRepository({ db }),
      planEntitlementsRepository: createPlanEntitlementsRepository({ db }),
      planEntitlementDefinitionRegistry,
    });
    const { maxFileSize } = organizationPlan.limits;
    const contentLength = getContentLengthHeader({ headers: context.req.header() });

    // Early rejection of an announced oversize, the usecase counts the bytes actually received
    if (
      isDocumentSizeLimitEnabled({ maxUploadSize: maxFileSize }) &&
      contentLength !== undefined &&
      contentLength > maxFileSize
    ) {
      throw createDocumentSizeTooLargeError();
    }

    if (uploadsInProgress.has(jti)) {
      throw createMcpUploadUrlAlreadyUsedError();
    }

    uploadsInProgress.add(jti);

    try {
      if (await usedUploads.get(jti)) {
        throw createMcpUploadUrlAlreadyUsedError();
      }

      const createDocument = createDocumentCreationUsecase({ ...deps });

      const { document } = await createDocument({
        fileStream: Readable.fromWeb(body),
        fileName,
        mimeType,
        userId,
        organizationId,
      });

      // Only after success, so a failed or interrupted upload can be retried with the same URL
      await usedUploads.set(jti, true, {
        expiresAt: Temporal.Instant.fromEpochMilliseconds(exp * 1000),
      });

      const { content: _, ...uploadedDocument } = formatDocumentForApi({ document });

      return context.json({ document: uploadedDocument });
    } finally {
      uploadsInProgress.delete(jti);
    }
  });
}
