import type { RouteDefinitionContext } from '../app/server.types';
import { Readable } from 'node:stream';
import { createDocumentsRepository } from '../documents/documents.repository';
import { getDocumentOrThrow } from '../documents/documents.usecases';
import { createOrganizationsRepository } from '../organizations/organizations.repository';
import { ensureUserIsInOrganization } from '../organizations/organizations.usecases';
import { MCP_DOWNLOAD_ROUTE_PATH } from './mcp.constants';
import { isMcpCredentialActive } from './mcp.credentials';
import { verifyDownloadToken } from './mcp.downloads.token';
import { createMcpInvalidDownloadUrlError } from './mcp.errors';

// The signed URL handed out by the create_document_download_url tool. The signed token is the only
// authentication: no header needed. Reading is safe to repeat, so the URL works until it expires.
export function registerMcpDownloadRoutes({
  app,
  db,
  config,
  documentsStorageService,
}: RouteDefinitionContext) {
  app.get(MCP_DOWNLOAD_ROUTE_PATH, async (context) => {
    const { payload } = await verifyDownloadToken({
      token: context.req.query('token'),
      authSecret: config.auth.secret,
    });

    if (!payload) {
      throw createMcpInvalidDownloadUrlError();
    }

    const { userId, organizationId, documentId, credential, iat } = payload;

    // Checked again at download time: access may have been revoked since the URL was issued
    if (
      !(await isMcpCredentialActive({
        credential,
        requiredPermission: 'documents:read',
        userId,
        issuedAt: iat,
        db,
      }))
    ) {
      throw createMcpInvalidDownloadUrlError();
    }

    await ensureUserIsInOrganization({
      userId,
      organizationId,
      organizationsRepository: createOrganizationsRepository({ db }),
    });

    const { document } = await getDocumentOrThrow({
      documentId,
      organizationId,
      documentsRepository: createDocumentsRepository({ db }),
    });

    const { fileStream } = await documentsStorageService.getFileStream({
      storageKey: document.originalStorageKey,
      fileEncryptionAlgorithm: document.fileEncryptionAlgorithm,
      fileEncryptionKekVersion: document.fileEncryptionKekVersion,
      fileEncryptionKeyWrapped: document.fileEncryptionKeyWrapped,
    });

    return context.body(Readable.toWeb(fileStream), 200, {
      // Same headers as the file route of the documents API (the global secure headers middleware has
      // the final say on X-Frame-Options there too)
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(document.name)}`,
      'Content-Length': String(document.originalSize),
      'X-Content-Type-Options': 'nosniff',
      'X-Frame-Options': 'DENY',
      // The URL carries a credential: keep it out of caches, referrers and search indexes
      'Cache-Control': 'private, no-store',
      'Referrer-Policy': 'no-referrer',
      'X-Robots-Tag': 'noindex, nofollow',
    });
  });
}
