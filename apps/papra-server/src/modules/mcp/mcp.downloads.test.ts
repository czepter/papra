import { Buffer } from 'node:buffer';
import { eq } from 'drizzle-orm';
import { describe, expect, test } from 'vitest';
import { apiKeysTable } from '../api-keys/api-keys.tables';
import { overrideConfig } from '../config/config.test-utils';
import { documentsTable } from '../documents/documents.table';
import { organizationMembersTable } from '../organizations/organizations.table';
import { createTestClock } from '../shared/clock/clock.test-utils';
import { MCP_DOWNLOAD_ROUTE_PATH, MCP_UPLOAD_ROUTE_PATH } from './mcp.constants';
import { issueDownloadToken } from './mcp.downloads.token';
import { ids, setupMcpTest } from './mcp.test-utils';

const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0, 255, 254, 10]);

async function setupDownloadTest(options: Parameters<typeof setupMcpTest>[0] = {}) {
  const context = await setupMcpTest(options);

  function toRequestPath({ url }: { url: string }) {
    const { pathname, search } = new URL(url, 'http://localhost');

    return `${pathname}${search}`;
  }

  // The seeded documents have no stored file, so a real one goes through the upload url
  async function uploadDocument({ fileName = 'scan.pdf' }: { fileName?: string } = {}) {
    const { data } = await context.callTool({
      name: 'create_document_upload_url',
      args: { organizationId: ids.orgA, fileName, mimeType: 'application/pdf' },
    });
    const response = await context.app.request(toRequestPath({ url: data.uploadUrl }), {
      method: 'PUT',
      body: new Uint8Array(PDF_BYTES),
    });
    const { document } = (await response.json()) as { document: { id: string } };

    return { documentId: document.id };
  }

  async function requestDownloadUrl({ documentId }: { documentId: string }) {
    const { data } = await context.callTool({
      name: 'create_document_download_url',
      args: { organizationId: ids.orgA, documentId },
    });

    return data as {
      downloadUrl: string;
      method: string;
      expiresAt: string;
      fileName: string;
      mimeType: string;
      size: number;
    };
  }

  async function get({ url }: { url: string }) {
    return context.app.request(toRequestPath({ url }));
  }

  return { ...context, toRequestPath, uploadDocument, requestDownloadUrl, get };
}

describe('mcp signed download urls', () => {
  test('the signed url returns the exact original bytes, without an authentication header', async () => {
    const { uploadDocument, requestDownloadUrl, get } = await setupDownloadTest({
      config: { appBaseUrl: 'https://papra.example.com/' },
    });
    const { documentId } = await uploadDocument();

    const { downloadUrl, method, fileName, mimeType, size } = await requestDownloadUrl({
      documentId,
    });

    expect(method).to.eql('GET');
    expect(fileName).to.eql('scan.pdf');
    expect(mimeType).to.eql('application/pdf');
    expect(size).to.eql(PDF_BYTES.length);
    expect(
      downloadUrl.startsWith(`https://papra.example.com${MCP_DOWNLOAD_ROUTE_PATH}?token=`),
    ).to.eql(true);

    const response = await get({ url: downloadUrl });

    expect(response.status).to.eql(200);
    expect(Buffer.from(await response.arrayBuffer()).equals(PDF_BYTES)).to.eql(true);
    expect(Object.fromEntries(response.headers)).to.include({
      'content-type': 'application/octet-stream',
      'content-disposition': `attachment; filename*=UTF-8''scan.pdf`,
      'content-length': String(PDF_BYTES.length),
      'x-content-type-options': 'nosniff',
      'cache-control': 'private, no-store',
      'referrer-policy': 'no-referrer',
      'x-robots-tag': 'noindex, nofollow',
    });
  });

  test('a non ascii file name is percent encoded in the content disposition', async () => {
    const { uploadDocument, requestDownloadUrl, get } = await setupDownloadTest();
    const { documentId } = await uploadDocument({ fileName: 'Rechnung März "1".pdf' });
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    const response = await get({ url: downloadUrl });

    expect(response.headers.get('content-disposition')).to.eql(
      `attachment; filename*=UTF-8''${encodeURIComponent('Rechnung März "1".pdf')}`,
    );
  });

  test('the url can be used several times until it expires', async () => {
    const { uploadDocument, requestDownloadUrl, get } = await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await get({ url: downloadUrl });

      expect(response.status).to.eql(200);
      expect(Buffer.from(await response.arrayBuffer()).equals(PDF_BYTES)).to.eql(true);
    }
  });

  test('a document of another organization or an unknown one is refused when the url is requested', async () => {
    const { callTool } = await setupDownloadTest();

    for (const documentId of [ids.docB1, 'doc_unknown00000000000000000']) {
      const { isError, data } = await callTool({
        name: 'create_document_download_url',
        args: { organizationId: ids.orgA, documentId },
      });

      expect(isError, documentId).to.eql(true);
      expect(data.error.code, documentId).to.eql('document.not_found');
    }
  });

  test('a missing, tampered, expired or foreign-secret token is rejected', async () => {
    const { uploadDocument, requestDownloadUrl, get, serverDependencies, db } =
      await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });
    // A real key, so only the expiry or the signature can cause the rejection
    const [apiKey] = await db.select().from(apiKeysTable).where(eq(apiKeysTable.userId, ids.alice));
    const tokenArgs = {
      userId: ids.alice,
      organizationId: ids.orgA,
      documentId,
      credential: { type: 'api-key' as const, apiKeyId: apiKey!.id },
    };

    // Positive control: the same claims signed correctly and not expired are accepted
    const valid = await issueDownloadToken({
      ...tokenArgs,
      authSecret: serverDependencies.config.auth.secret,
    });
    expect((await get({ url: `${MCP_DOWNLOAD_ROUTE_PATH}?token=${valid.token}` })).status).to.eql(
      200,
    );

    const expired = await issueDownloadToken({
      ...tokenArgs,
      authSecret: serverDependencies.config.auth.secret,
      clock: createTestClock({ now: '2020-01-01T00:00:00Z' }).clock,
    });
    const foreign = await issueDownloadToken({
      ...tokenArgs,
      authSecret: `${overrideConfig().auth.secret}-other`,
    });

    for (const url of [
      MCP_DOWNLOAD_ROUTE_PATH,
      `${downloadUrl}x`,
      `${MCP_DOWNLOAD_ROUTE_PATH}?token=${expired.token}`,
      `${MCP_DOWNLOAD_ROUTE_PATH}?token=${foreign.token}`,
    ]) {
      const response = await get({ url });

      expect(response.status, url).to.eql(401);
      expect(((await response.json()) as any).error.code, url).to.eql('mcp.invalid_download_url');
    }
  });

  test('upload and download tokens are not interchangeable', async () => {
    const { uploadDocument, requestDownloadUrl, get, app, callTool, toRequestPath } =
      await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });
    const { data } = await callTool({
      name: 'create_document_upload_url',
      args: { organizationId: ids.orgA, fileName: 'a.pdf', mimeType: 'application/pdf' },
    });
    const uploadToken = new URL(data.uploadUrl).searchParams.get('token');
    const downloadToken = new URL(downloadUrl).searchParams.get('token');

    const downloadWithUploadToken = await get({
      url: `${MCP_DOWNLOAD_ROUTE_PATH}?token=${uploadToken}`,
    });
    const uploadWithDownloadToken = await app.request(
      toRequestPath({ url: `${MCP_UPLOAD_ROUTE_PATH}?token=${downloadToken}` }),
      { method: 'PUT', body: 'x' },
    );

    expect(downloadWithUploadToken.status).to.eql(401);
    expect(((await downloadWithUploadToken.json()) as any).error.code).to.eql(
      'mcp.invalid_download_url',
    );
    expect(uploadWithDownloadToken.status).to.eql(401);
    expect(((await uploadWithDownloadToken.json()) as any).error.code).to.eql(
      'mcp.invalid_upload_url',
    );
  });

  test('deleting the api key disables the urls it requested', async () => {
    const { uploadDocument, requestDownloadUrl, get, db } = await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    await db.delete(apiKeysTable).where(eq(apiKeysTable.userId, ids.alice));
    const response = await get({ url: downloadUrl });

    expect(response.status).to.eql(401);
    expect(((await response.json()) as any).error.code).to.eql('mcp.invalid_download_url');
  });

  test('an api key that lost the documents:read permission disables the url', async () => {
    const { uploadDocument, requestDownloadUrl, get, db } = await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    await db
      .update(apiKeysTable)
      .set({ permissions: ['documents:create'] })
      .where(eq(apiKeysTable.userId, ids.alice));
    const response = await get({ url: downloadUrl });

    expect(response.status).to.eql(401);
    expect(((await response.json()) as any).error.code).to.eql('mcp.invalid_download_url');
  });

  test('a user removed from the organization cannot use the url any more', async () => {
    const { uploadDocument, requestDownloadUrl, get, db } = await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    await db.delete(organizationMembersTable).where(eq(organizationMembersTable.userId, ids.alice));

    expect((await get({ url: downloadUrl })).status).to.eql(403);
  });

  test('a document hard deleted after the url was issued answers not found', async () => {
    const { uploadDocument, requestDownloadUrl, get, db } = await setupDownloadTest();
    const { documentId } = await uploadDocument();
    const { downloadUrl } = await requestDownloadUrl({ documentId });

    await db.delete(documentsTable).where(eq(documentsTable.id, documentId));
    const response = await get({ url: downloadUrl });

    expect(response.status).to.eql(404);
    expect(((await response.json()) as any).error.code).to.eql('document.not_found');
  });

  test('the route does not exist when the mcp server is disabled', async () => {
    const { app } = await setupMcpTest({ config: { mcp: { enabled: false } } });

    const response = await app.request(`${MCP_DOWNLOAD_ROUTE_PATH}?token=x`);

    expect(response.status).to.eql(404);
  });
});
