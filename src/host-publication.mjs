import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { safeReferencePath } from './workspace-authority.mjs';
import { imageInfo } from './media.mjs';

const sha = (b) => createHash('sha256').update(b).digest('hex');
const invalid = () => Object.assign(new Error('宿主发布回执与实际成果不一致。'), { code: 'HOST_PUBLICATION_RESULT_INVALID' });
const sameFile = (a, b) => a.relativePath === b.relativePath && a.sha256 === b.sha256 && a.byteLength === b.byteLength;
const proofKeys = ['mediaReceiptId', 'mediaAttemptId'];
const proofValid = (f) =>
  /^[a-f0-9]{64}$/.test(f?.mediaReceiptId || '') &&
  typeof f.mediaAttemptId === 'string' &&
  f.mediaAttemptId.length > 0 &&
  f.mediaAttemptId.length <= 256;

export const TOOL_NAME = 'ecom_visual_image_run';

/**
 * Invokes the bound publication host/service and validates every returned proof
 * and optional <=8 MiB preview against the real bytes on disk.
 */
export async function completeHostPublication({ ctx, input, record, assertCurrent, atomic, saveRecord, toolCallId }) {
  if (typeof ctx.imagePublicationHost?.invoke !== 'function') return;
  const delivery = record.delivery;
  const root = record.outputAuthority?.root;
  if (!root || delivery?.publicationStatus !== 'published' || !delivery.files?.length) return;

  const originalFiles = delivery.files;
  const commit = () => {
    assertCurrent();
    const { manifest, ...body } = record.delivery;
    const file = safeReferencePath(root, manifest.relativePath);
    const bytes = Buffer.from(JSON.stringify(body, null, 2) + '\n');
    atomic(file, bytes);
    assertCurrent();
    record.delivery = {
      ...body,
      manifest: { relativePath: manifest.relativePath, sha256: sha(bytes), byteLength: bytes.length },
    };
    saveRecord();
  };

  try {
    assertCurrent();
    const fields = ['relativePath', 'sha256', 'byteLength', 'mimeType', 'role', 'panelId', 'width', 'height'];
    const files = originalFiles.map((f) =>
      Object.fromEntries(fields.filter((k) => f[k] !== undefined).map((k) => [k, f[k]])),
    );
    const published = await ctx.imagePublicationHost.invoke(
      { operation: TOOL_NAME, args: { action: 'publish', requestId: input.requestId, files } },
      toolCallId,
    );
    assertCurrent();

    if (
      published?.publicationStatus !== 'published' ||
      published.origin !== 'local-image-publication' ||
      !Array.isArray(published.files) ||
      published.files.length < files.length ||
      published.files.length > files.length + 1
    ) {
      throw invalid();
    }

    const seen = new Set();
    const next = [];
    for (const file of published.files) {
      if (!proofValid(file) || seen.has(file.relativePath)) throw invalid();
      seen.add(file.relativePath);
      const original = originalFiles.find((f) => f.relativePath === file.relativePath);
      if (original) {
        if (!sameFile(original, file) || file.role !== original.role) throw invalid();
        next.push({ ...original, ...Object.fromEntries(proofKeys.map((k) => [k, file[k]])) });
      } else {
        const primary = delivery.primary;
        if (
          file.role !== 'preview' ||
          file.mimeType !== 'image/png' ||
          file.sourceRelativePath !== primary.relativePath ||
          file.sourceSha256 !== primary.sha256 ||
          path.posix.dirname(file.relativePath) !== path.posix.dirname(primary.relativePath) ||
          !Number.isSafeInteger(file.byteLength) ||
          file.byteLength < 1 ||
          file.byteLength > 8 * 1024 * 1024
        ) {
          throw invalid();
        }
        const target = safeReferencePath(root, file.relativePath);
        const bytes = fs.readFileSync(target);
        const info = imageInfo(bytes);
        if (
          bytes.length !== file.byteLength ||
          sha(bytes) !== file.sha256 ||
          info.mimeType !== file.mimeType ||
          info.width !== file.width ||
          info.height !== file.height
        ) {
          throw invalid();
        }
        next.push({
          role: 'preview',
          path: target,
          relativePath: file.relativePath,
          sha256: file.sha256,
          byteLength: file.byteLength,
          mimeType: file.mimeType,
          width: file.width,
          height: file.height,
          sourceRelativePath: file.sourceRelativePath,
          sourceSha256: file.sourceSha256,
          label: '长图预览（原图另附）',
          ...Object.fromEntries(proofKeys.map((k) => [k, file[k]])),
        });
      }
    }

    if (originalFiles.some((f) => !next.some((n) => sameFile(n, f)))) throw invalid();
    const ordered = originalFiles.map((f) => next.find((n) => n.relativePath === f.relativePath));
    ordered.push(...next.filter((f) => !originalFiles.some((o) => o.relativePath === f.relativePath)));

    record.hostPublication = {
      status: 'published',
      origin: 'local-image-publication',
      receivedAt: new Date().toISOString(),
      fileCount: ordered.length,
    };
    record.delivery = {
      ...delivery,
      files: ordered,
      primary: ordered.find((f) => f.relativePath === delivery.primary.relativePath),
      acceptanceStatus: 'ready_for_proposal',
      code: 'HOST_MEDIA_PROOFS_VERIFIED',
      message: '分屏、原始长图及可核验媒体发布回执已保存，可交审阅或交付；尚未代替人工确认验收。',
    };
    commit();
  } catch (error) {
    assertCurrent();
    delete record.hostPublication;
    record.delivery = {
      ...delivery,
      acceptanceStatus: 'blocked',
      code: /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'HOST_PUBLICATION_FAILED',
      message: '图片已保存；媒体发布回执未完成，可沿用原 requestId 执行 deliver 恢复，未重新生图。',
    };
    commit();
  }
}
