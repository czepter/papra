import { Buffer } from 'node:buffer';
import { describe, expect, test } from 'vitest';
import { eq } from 'drizzle-orm';
import { apiKeysTable } from '../api-keys/api-keys.tables';
import { documentsTable } from '../documents/documents.table';
import { organizationMembersTable } from '../organizations/organizations.table';
import { overrideConfig } from '../config/config.test-utils';
import { createTestClock } from '../shared/clock/clock.test-utils';
import { MCP_UPLOAD_ROUTE_PATH } from './mcp.constants';
import { ids, setupMcpTest } from './mcp.test-utils';
import { issueUploadToken } from './mcp.uploads.token';

const PDF_BYTES = Buffer.from([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0, 255, 254, 10]);

async function setupUploadTest(options: Parameters<typeof setupMcpTest>[0] = {}) {
  const context = await setupMcpTest(options);

  async function requestUploadUrl() {
    const { data } = await context.callTool({
      name: 'create_document_upload_url',
      args: { organizationId: ids.orgA, fileName: 'scan.pdf', mimeType: 'application/pdf' },
    });

    return data as {
      uploadUrl: string;
      method: string;
      expiresAt: string;
      maxFileSize: number | null;
    };
  }

  async function put({ url, body = PDF_BYTES }: { url: string; body?: Buffer }) {
    const { pathname, search } = new URL(url, 'http://localhost');
    const response = await context.app.request(`${pathname}${search}`, {
      method: 'PUT',
      body: new Uint8Array(body),
    });

    return { status: response.status, body: (await response.json()) as any };
  }

  const countDocuments = async () => (await context.db.select().from(documentsTable)).length;

  return { ...context, requestUploadUrl, put, countDocuments };
}

describe('mcp signed upload urls', () => {
  test('the signed url stores the raw bytes as a document, without an authentication header', async () => {
    const { requestUploadUrl, put, db, serverDependencies } = await setupUploadTest({
      config: { appBaseUrl: 'https://papra.example.com/' },
    });

    const { uploadUrl, method } = await requestUploadUrl();

    expect(method).to.eql('PUT');
    expect(uploadUrl.startsWith(`https://papra.example.com${MCP_UPLOAD_ROUTE_PATH}?token=`)).to.eql(
      true,
    );

    const { status, body } = await put({ url: uploadUrl });

    expect(status).to.eql(200);
    expect(body.document).to.include({
      organizationId: ids.orgA,
      name: 'scan.pdf',
      mimeType: 'application/pdf',
      originalSize: PDF_BYTES.length,
      createdBy: ids.alice,
    });
    expect(body.document).not.to.have.property('content');
    expect(body.document).not.to.have.property('originalStorageKey');

    const [row] = await db
      .select()
      .from(documentsTable)
      .where(eq(documentsTable.id, body.document.id));
    const { fileStream } = await serverDependencies.documentsStorageService.getFileStream({
      storageKey: row!.originalStorageKey,
      fileEncryptionAlgorithm: row!.fileEncryptionAlgorithm,
      fileEncryptionKekVersion: row!.fileEncryptionKekVersion,
      fileEncryptionKeyWrapped: row!.fileEncryptionKeyWrapped,
    });
    const chunks: Buffer[] = [];
    for await (const chunk of fileStream) {
      chunks.push(Buffer.from(chunk));
    }

    expect(Buffer.concat(chunks).equals(PDF_BYTES)).to.eql(true);
  });

  test('a url creates one document only', async () => {
    const { requestUploadUrl, put, countDocuments } = await setupUploadTest();
    const { uploadUrl } = await requestUploadUrl();

    await put({ url: uploadUrl });
    const count = await countDocuments();
    const second = await put({ url: uploadUrl, body: Buffer.from('other content') });

    expect(second.status).to.eql(409);
    expect(second.body.error.code).to.eql('mcp.upload_url_already_used');
    expect(await countDocuments()).to.eql(count);
  });

  test('a missing, tampered, expired or foreign-secret token is rejected', async () => {
    const { requestUploadUrl, put, countDocuments, serverDependencies, db } =
      await setupUploadTest();
    const { uploadUrl } = await requestUploadUrl();
    // A real key, so only the expiry or the signature can cause the rejection
    const [apiKey] = await db.select().from(apiKeysTable).where(eq(apiKeysTable.userId, ids.alice));
    const tokenArgs = {
      userId: ids.alice,
      organizationId: ids.orgA,
      fileName: 'scan.pdf',
      mimeType: 'application/pdf',
      credential: { type: 'api-key' as const, apiKeyId: apiKey!.id },
    };

    const expired = await issueUploadToken({
      ...tokenArgs,
      authSecret: serverDependencies.config.auth.secret,
      clock: createTestClock({ now: '2020-01-01T00:00:00Z' }).clock,
    });
    const foreign = await issueUploadToken({
      ...tokenArgs,
      authSecret: `${overrideConfig().auth.secret}-other`,
    });

    // Positive control: the same claims signed correctly and not expired are accepted
    const valid = await issueUploadToken({
      ...tokenArgs,
      authSecret: serverDependencies.config.auth.secret,
    });
    expect((await put({ url: `${MCP_UPLOAD_ROUTE_PATH}?token=${valid.token}` })).status).to.eql(
      200,
    );
    const count = await countDocuments();

    for (const url of [
      MCP_UPLOAD_ROUTE_PATH,
      `${uploadUrl}x`,
      `${MCP_UPLOAD_ROUTE_PATH}?token=${expired.token}`,
      `${MCP_UPLOAD_ROUTE_PATH}?token=${foreign.token}`,
    ]) {
      const { status, body } = await put({ url });

      expect(status, url).to.eql(401);
      expect(body.error.code, url).to.eql('mcp.invalid_upload_url');
    }

    expect(await countDocuments()).to.eql(count);
  });

  test('deleting the api key disables the urls it requested', async () => {
    const { requestUploadUrl, put, db } = await setupUploadTest();
    const { uploadUrl } = await requestUploadUrl();

    await db.delete(apiKeysTable).where(eq(apiKeysTable.userId, ids.alice));
    const { status, body } = await put({ url: uploadUrl });

    expect(status).to.eql(401);
    expect(body.error.code).to.eql('mcp.invalid_upload_url');
  });

  test('a user removed from the organization cannot use the url any more', async () => {
    const { requestUploadUrl, put, db, countDocuments } = await setupUploadTest();
    const { uploadUrl } = await requestUploadUrl();
    const count = await countDocuments();

    await db.delete(organizationMembersTable).where(eq(organizationMembersTable.userId, ids.alice));
    const { status } = await put({ url: uploadUrl });

    expect(status).to.eql(403);
    expect(await countDocuments()).to.eql(count);
  });

  test('a file over the plan limit is rejected and the url stays usable', async () => {
    const { requestUploadUrl, put, countDocuments } = await setupUploadTest({
      config: { documentsStorage: { maxUploadSize: 10 } },
    });
    const { uploadUrl, maxFileSize } = await requestUploadUrl();
    const count = await countDocuments();

    expect(maxFileSize).to.eql(10);

    const tooLarge = await put({ url: uploadUrl, body: Buffer.from('12345678901') });

    expect(tooLarge.status).to.eql(413);
    expect(tooLarge.body.error.code).to.eql('document.size_too_large');
    expect(await countDocuments()).to.eql(count);
    expect((await put({ url: uploadUrl, body: Buffer.from('1234567890') })).status).to.eql(200);
  });

  test('the route does not exist when the mcp server is disabled', async () => {
    const { app } = await setupMcpTest({ config: { mcp: { enabled: false } } });

    const response = await app.request(`${MCP_UPLOAD_ROUTE_PATH}?token=x`, {
      method: 'PUT',
      body: 'x',
    });

    expect(response.status).to.eql(404);
  });
});
