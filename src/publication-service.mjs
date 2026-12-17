import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { createWorkspaceAuthority, safeReferencePath } from './workspace-authority.mjs';
import { imageInfo } from './media.mjs';

export const PUBLICATION_SERVICE_ID = 'ecom-visual-image-publication';
export const PLUGIN_ID = 'ecom-visual-image';
export const TOOL_NAME = 'ecom_visual_image_run';
export const PACKAGE_VERSION = '1.0.0';

const permission = `openclaw:${PLUGIN_ID}:${TOOL_NAME}`;
const origin = 'plugin-image-publication';
const sha = (b) => createHash('sha256').update(b).digest('hex');
const digest = (v) => sha(JSON.stringify(v));
const fail = (code) => {
  throw Object.assign(new Error(code), { code });
};
const fields = [
  'relativePath',
  'sha256',
  'byteLength',
  'mimeType',
  'role',
  'panelId',
  'width',
  'height',
  'sourceRelativePath',
  'sourceSha256',
];
const fileIdentity = (f) => Object.fromEntries(fields.filter((k) => f[k] !== undefined).map((k) => [k, f[k]]));
const statVersion = (s) => [s.dev, s.ino, s.size, s.mtimeNs, s.ctimeNs].join(':');

function ensureDir(root, name) {
  const target = path.join(root, name);
  try {
    fs.mkdirSync(target, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isDirectory() || fs.realpathSync(target) !== target) {
    fail('IMAGE_PUBLICATION_PATH_INVALID');
  }
  return target;
}

function readJson(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) fail('IMAGE_PUBLICATION_RECORD_INVALID');
    return JSON.parse(fs.readFileSync(fd, 'utf8'));
  } finally {
    fs.closeSync(fd);
  }
}

function optionalJson(file) {
  try {
    return readJson(file);
  } catch (e) {
    if (e.code === 'ENOENT') return null;
    throw e;
  }
}

function writeImmutable(file, value, guard) {
  guard();
  const tmp = file + '.' + randomUUID() + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(value) + '\n', { flag: 'wx', mode: 0o600 });
  try {
    guard();
    try {
      fs.linkSync(tmp, file);
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (digest(readJson(file)) !== digest(value)) fail('IMAGE_PUBLICATION_CONFLICT');
    }
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function verifiedBytesFor(scope, ctx, file) {
  if (
    file.mimeType !== 'image/png' ||
    !['image', 'panel', 'long-image', 'preview'].includes(file.role) ||
    !/^[a-f0-9]{64}$/.test(file.sha256 || '') ||
    !Number.isSafeInteger(file.byteLength) ||
    file.byteLength < 1 ||
    file.byteLength > 200_000_000
  ) {
    fail('IMAGE_PUBLICATION_INPUT_INVALID');
  }

  const m = /^outputs\/([a-zA-Z0-9][a-zA-Z0-9._-]{0,79})\/([a-f0-9]{16})\/([a-f0-9]{16})\/[^/]+\.png$/.exec(
    file.relativePath || '',
  );
  if (!m || m[1] !== ctx.agentId || m[2] !== sha(ctx.sessionId).slice(0, 16)) {
    fail('IMAGE_PUBLICATION_PATH_INVALID');
  }

  const target = safeReferencePath(scope.root, file.relativePath);
  const fd = fs.openSync(target, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const before = fs.fstatSync(fd, { bigint: true });
    if (!before.isFile() || before.size !== BigInt(file.byteLength)) fail('IMAGE_PUBLICATION_FILE_CHANGED');
    const bytes = fs.readFileSync(fd);
    const info = imageInfo(bytes);
    if (
      sha(bytes) !== file.sha256 ||
      info.mimeType !== file.mimeType ||
      info.width !== file.width ||
      info.height !== file.height ||
      statVersion(before) !== statVersion(fs.fstatSync(fd, { bigint: true })) ||
      statVersion(before) !== statVersion(fs.lstatSync(target, { bigint: true }))
    ) {
      fail('IMAGE_PUBLICATION_FILE_CHANGED');
    }
    if (info.width * info.height > 100_000_000) fail('IMAGE_PUBLICATION_INPUT_INVALID');
    return bytes;
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Plugin-owned publication service that verifies PNG integrity, exact vertical
 * pixel concatenation for stitched detail pages, auto-generates a <= 8 MiB
 * preview PNG for oversized long images, and records immutable SHA-256 receipts.
 */
export function createPublicationService(api) {
  let active = false;
  let generation = 0;

  const getConfig = () => api.runtime?.config?.current?.() || api.config || {};
  const isToolGranted = (cfg, agentId) => {
    const agentEntry = cfg?.agents?.entries?.[agentId];
    if (!agentEntry?.tools) return true;
    const t = agentEntry.tools;
    const allowed = !Array.isArray(t.allow) || [permission, TOOL_NAME].some((n) => t.allow.includes(n));
    const denied = Array.isArray(t.deny) && [permission, TOOL_NAME].some((n) => t.deny.includes(n));
    return allowed && !denied;
  };

  return {
    id: PUBLICATION_SERVICE_ID,
    isActive() {
      return active;
    },
    start() {
      active = true;
      generation++;
    },
    stop() {
      active = false;
      generation++;
    },
    bind(ctx) {
      return {
        invoke: async (input, toolCallId) => {
          const epoch = generation;
          const live = () => {
            if (!active || epoch !== generation) fail('IMAGE_PUBLICATION_SERVICE_UNAVAILABLE');
            if (typeof ctx.assertInvocationCurrent === 'function') ctx.assertInvocationCurrent();
          };
          live();

          const authority = createWorkspaceAuthority(api, ctx, getConfig());
          const scope = authority.publicationSnapshot();

          const guard = () => {
            live();
            authority.assertCurrent();
            if (!isToolGranted(getConfig(), ctx.agentId)) fail('IMAGE_PUBLICATION_TOOL_NOT_GRANTED');
          };
          guard();

          if (
            input?.operation !== TOOL_NAME ||
            input.args?.action !== 'publish' ||
            !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(input.args?.requestId || '') ||
            !Array.isArray(input.args.files) ||
            !input.args.files.length ||
            input.args.files.length > 21 ||
            typeof toolCallId !== 'string' ||
            !toolCallId ||
            toolCallId.length > 256
          ) {
            fail('IMAGE_PUBLICATION_INPUT_INVALID');
          }

          const files = input.args.files.map(fileIdentity);
          const requestId = input.args.requestId;
          if (new Set(files.map((f) => f.relativePath)).size !== files.length) {
            fail('IMAGE_PUBLICATION_INPUT_INVALID');
          }

          const fingerprint = digest(files);
          const operationId = digest([origin, PLUGIN_ID, scope.root, ctx.agentId, ctx.sessionKey, ctx.sessionId, requestId]);
          const operationsDir = ensureDir(scope.root, '.ecom-visual-publications');
          const receiptsDir = ensureDir(scope.root, '.ecom-media-receipts');
          const operationFile = path.join(operationsDir, operationId + '.json');
          const intentFile = path.join(operationsDir, operationId + '.intent.json');
          const existing = optionalJson(operationFile);

          const actual = [];
          for (const f of files) {
            guard();
            actual.push({ file: f, bytes: verifiedBytesFor(scope, ctx, f) });
          }

          if (existing) {
            if (existing.fingerprint !== fingerprint) fail('IMAGE_PUBLICATION_CONFLICT');
            for (const f of existing.result.files) {
              guard();
              verifiedBytesFor(scope, ctx, f);
              const receipt = readJson(path.join(receiptsDir, f.mediaReceiptId + '.json'));
              if (
                receipt.issuer?.pluginId !== PLUGIN_ID ||
                receipt.origin !== origin ||
                receipt.receiptId !== f.mediaReceiptId ||
                receipt.attempts?.[0]?.attemptId !== f.mediaAttemptId ||
                receipt.output?.sha256 !== f.sha256 ||
                receipt.output?.relativePath !== f.relativePath ||
                receipt.output?.byteLength !== f.byteLength
              ) {
                fail('IMAGE_PUBLICATION_RECORD_INVALID');
              }
            }
            guard();
            return existing.result;
          }

          const panels = actual.filter((f) => f.file.role === 'panel');
          const longs = actual.filter((f) => f.file.role === 'long-image');

          if (panels.length) {
            if (
              longs.length !== 1 ||
              panels.length + 1 !== files.length ||
              new Set(panels.map((f) => f.file.panelId)).size !== panels.length ||
              panels.some((f) => !f.file.panelId) ||
              panels.some((f) => f.file.width !== longs[0].file.width) ||
              panels.reduce((n, p) => n + p.file.height, 0) !== longs[0].file.height
            ) {
              fail('IMAGE_PUBLICATION_COMPOSITION_INVALID');
            }

            const { default: sharp } = await import('sharp');
            guard();
            const longRaw = await sharp(longs[0].bytes, { limitInputPixels: 100_000_000 }).ensureAlpha().raw().toBuffer();
            let offset = 0;
            for (const panel of panels) {
              const raw = await sharp(panel.bytes, { limitInputPixels: 100_000_000 }).ensureAlpha().raw().toBuffer();
              guard();
              if (!raw.equals(longRaw.subarray(offset, offset + raw.length))) {
                fail('IMAGE_PUBLICATION_COMPOSITION_INVALID');
              }
              offset += raw.length;
            }

            if (longs[0].bytes.length > 8 * 1024 * 1024) {
              const preview = await sharp(longs[0].bytes, { limitInputPixels: 100_000_000 })
                .resize({ width: 512, height: 4096, fit: 'inside', withoutEnlargement: true })
                .png()
                .toBuffer();
              guard();
              const info = imageInfo(preview);
              const relativePath = longs[0].file.relativePath.replace(/\.png$/, '-preview.png');
              const target = path.join(scope.root, relativePath);
              safeReferencePath(scope.root, path.dirname(relativePath));
              if (fs.existsSync(target)) {
                if (sha(fs.readFileSync(target)) !== sha(preview)) fail('IMAGE_PUBLICATION_CONFLICT');
              } else {
                guard();
                fs.writeFileSync(target, preview, { flag: 'wx', mode: 0o600 });
              }
              if (preview.length > 8 * 1024 * 1024) fail('IMAGE_PUBLICATION_PREVIEW_TOO_LARGE');
              files.push({
                relativePath,
                sha256: sha(preview),
                byteLength: preview.length,
                mimeType: 'image/png',
                width: info.width,
                height: info.height,
                role: 'preview',
                sourceRelativePath: longs[0].file.relativePath,
                sourceSha256: longs[0].file.sha256,
              });
            }
          } else if (files.some((f) => f.role !== 'image')) {
            fail('IMAGE_PUBLICATION_COMPOSITION_INVALID');
          }

          let intent = optionalJson(intentFile);
          if (!intent) {
            intent = {
              schemaVersion: 1,
              origin,
              pluginId: PLUGIN_ID,
              operationId,
              requestId,
              fingerprint,
              files,
              createdAt: Date.now(),
              toolCallId,
            };
            writeImmutable(intentFile, intent, guard);
          }
          if (
            intent.fingerprint !== fingerprint ||
            digest(intent.files) !== digest(files) ||
            intent.operationId !== operationId
          ) {
            fail('IMAGE_PUBLICATION_CONFLICT');
          }

          const published = files.map((file, index) => {
            guard();
            verifiedBytesFor(scope, ctx, file);
            const receiptId = digest([origin, PLUGIN_ID, operationId, index]);
            const attemptId = digest([origin, receiptId, fingerprint]);
            const output = { ...file, ok: true, status: 'completed', deliveryStatus: 'delivered', origin, receiptId, attemptId };
            const record = {
              schemaVersion: 1,
              kind: 'image',
              origin,
              issuer: { pluginId: PLUGIN_ID, version: PACKAGE_VERSION, serviceId: PUBLICATION_SERVICE_ID },
              receiptId,
              operationId,
              requestId,
              createdAt: intent.createdAt,
              status: 'completed',
              cloudGenerationProof: false,
              attempts: [
                {
                  attemptId,
                  status: 'completed',
                  origin,
                  sessionKey: ctx.sessionKey,
                  sessionId: ctx.sessionId,
                  toolCallId: intent.toolCallId,
                },
              ],
              output,
              ...(file.role === 'long-image'
                ? { composition: { kind: 'vertical-png-concatenation', sources: panels.map((p) => fileIdentity(p.file)) } }
                : {}),
              ...(file.role === 'preview'
                ? {
                    composition: {
                      kind: 'scaled-preview',
                      sourceRelativePath: file.sourceRelativePath,
                      sourceSha256: file.sourceSha256,
                    },
                  }
                : {}),
            };
            writeImmutable(path.join(receiptsDir, receiptId + '.json'), record, guard);
            return { ...file, mediaReceiptId: receiptId, mediaAttemptId: attemptId };
          });

          const result = {
            ok: true,
            publicationStatus: 'published',
            origin: 'local-image-publication',
            issuer: { pluginId: PLUGIN_ID, serviceId: PUBLICATION_SERVICE_ID },
            cloudGenerationProof: false,
            files: published,
          };
          writeImmutable(operationFile, { schemaVersion: 1, origin, operationId, fingerprint, result }, guard);
          guard();
          return result;
        },
      };
    },
  };
}
