import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';

import plugin, {
  PLUGIN_ID,
  TOOL_NAME,
  PUBLICATION_SERVICE_ID,
  PUBLIC_DETAILS_LIMIT,
  createRunner,
  createPublicationService,
  composePanels,
  renderAnnotation,
  validateAnnotation,
  imageInfo,
  safeReferencePath,
  boundedPublicDetails,
} from '../index.mjs';

async function makePng(width, height, color = { r: 220, g: 120, b: 80, alpha: 1 }) {
  return sharp({ create: { width, height, channels: 4, background: color } }).png().toBuffer();
}

function createTestEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-visual-image-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'inputs'), { recursive: true });

  const calls = [];
  const provider = {
    id: 'mock-image-provider',
    label: 'Mock Image Provider',
    defaultModel: 'mock-gen-v1',
    models: ['mock-gen-v1'],
    capabilities: {
      generate: { enabled: true, supportsSize: true, supportsAspectRatio: true },
      edit: { enabled: true, maxInputImages: 5, supportsSize: true, supportsAspectRatio: true },
      geometry: { sizes: ['200x300', '1024x1536'] },
    },
    async generateImage(req) {
      calls.push({
        prompt: req.prompt,
        size: req.size,
        model: req.model,
        inputCount: req.inputImages?.length || 0,
        inputNames: (req.inputImages || []).map((i) => i.fileName),
      });
      const [w, h] = (req.size || '200x300').split('x').map(Number);
      const seed = calls.length;
      const buf = await makePng(w, h, {
        r: (seed * 53) % 255,
        g: (seed * 97) % 255,
        b: (seed * 149) % 255,
        alpha: 1,
      });
      return {
        model: req.model || 'mock-gen-v1',
        metadata: { requestId: `cloud-req-${seed}` },
        images: [{ buffer: buf, mimeType: 'image/png' }],
      };
    },
  };

  const api = {
    runtime: {
      imageGeneration: {
        listProviders: () => [provider],
      },
    },
    pluginConfig: { timeoutMs: 30_000 },
    config: {},
  };

  const publication = createPublicationService(api);
  publication.start();

  const ctx = {
    agentId: 'ecom-designer',
    sessionKey: 'agent:ecom-designer:session:test',
    sessionId: 'sess-test-001',
    workspaceDir: dir,
    agentDir: dir,
    fsPolicy: { workspaceOnly: true, root: dir },
    assertInvocationCurrent() {},
  };
  ctx.imagePublicationHost = publication.bind(ctx);

  return { dir, calls, api, ctx, publication, run: createRunner(api, ctx) };
}

test('OpenClaw plugin registration exposes expected tool and service', () => {
  const registeredTools = [];
  const registeredServices = [];
  plugin.register({
    runtime: { imageGeneration: { listProviders: () => [] } },
    registerService: (svc) => registeredServices.push(svc),
    registerTool: (factory, meta) => registeredTools.push({ factory, meta }),
  });

  assert.equal(plugin.id, PLUGIN_ID);
  assert.equal(registeredServices.length, 1);
  assert.equal(registeredServices[0].id, PUBLICATION_SERVICE_ID);
  assert.equal(registeredTools.length, 1);
  assert.deepEqual(registeredTools[0].meta.names, [TOOL_NAME]);
});

test('imageInfo validates PNG/JPEG/WebP and rejects corrupted containers', async () => {
  const png = await makePng(64, 48);
  assert.deepEqual(imageInfo(png), { mimeType: 'image/png', extension: 'png', width: 64, height: 48 });

  const jpg = await sharp(png).jpeg().toBuffer();
  assert.deepEqual(imageInfo(jpg), { mimeType: 'image/jpeg', extension: 'jpg', width: 64, height: 48 });

  const webp = await sharp(png).webp().toBuffer();
  assert.deepEqual(imageInfo(webp), { mimeType: 'image/webp', extension: 'webp', width: 64, height: 48 });

  assert.throws(() => imageInfo(Buffer.from('not-an-image')));
  assert.throws(() => imageInfo(png.subarray(0, png.length - 5)));
});

test('composePanels losslessly stitches equal-width panels and rejects width mismatches', async () => {
  const p1 = await makePng(100, 120, { r: 255, g: 0, b: 0, alpha: 1 });
  const p2 = await makePng(100, 80, { r: 0, g: 255, b: 0, alpha: 1 });
  const combined = await composePanels([p1, p2]);
  assert.equal(combined.width, 100);
  assert.equal(combined.height, 200);
  assert.equal(combined.mimeType, 'image/png');

  const mismatched = await makePng(120, 80);
  await assert.rejects(() => composePanels([p1, mismatched]), (err) => err.code === 'PANEL_WIDTH_MISMATCH');
});

test('safeReferencePath blocks path traversal, hidden files, and symlinks', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ecom-safe-path-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.mkdirSync(path.join(dir, 'inputs'));
  fs.writeFileSync(path.join(dir, 'inputs', 'a.png'), 'ok');
  fs.symlinkSync(path.join(dir, 'inputs', 'a.png'), path.join(dir, 'inputs', 'link.png'));

  assert.equal(safeReferencePath(dir, 'inputs/a.png'), path.join(fs.realpathSync(dir), 'inputs', 'a.png'));
  assert.throws(() => safeReferencePath(dir, '../etc/passwd'), (e) => e.code === 'INVALID_REFERENCES');
  assert.throws(() => safeReferencePath(dir, '.secret.png'), (e) => e.code === 'INVALID_REFERENCES');
  assert.throws(() => safeReferencePath(dir, '/abs/path.png'), (e) => e.code === 'INVALID_REFERENCES');
  assert.throws(() => safeReferencePath(dir, 'inputs/link.png'), (e) => e.code === 'UNSAFE_REFERENCE_PATH');
});

test('annotate renders product callouts and rejects overlapping boxes', async (t) => {
  const env = createTestEnv(t);
  const prod = await makePng(200, 200, { r: 40, g: 90, b: 140, alpha: 1 });
  fs.writeFileSync(path.join(env.dir, 'inputs', 'front.png'), prod);

  const layout = {
    background: '#ffffff',
    lineColor: '#315f79',
    textColor: '#202020',
    fontSize: 20,
    heading: { text: '结构标注', box: { x: 200, y: 16, width: 200, height: 56 } },
    images: [{ id: 'front', file: 'inputs/front.png', box: { x: 200, y: 90, width: 200, height: 200 } }],
    labels: [
      {
        imageId: 'front',
        text: '防烫手柄',
        componentBox: { x: 0.6, y: 0.3, width: 0.3, height: 0.4 },
        anchor: { x: 0.75, y: 0.5 },
        box: { x: 430, y: 160, width: 150, height: 64 },
      },
    ],
  };

  assert.equal(validateAnnotation(layout, '600x360').width, 600);
  const res = await env.run('call-ann', {
    action: 'annotate',
    requestId: 'ann-v1',
    size: '600x360',
    annotationLayout: layout,
  });
  assert.equal(res.details.ok, true);
  assert.equal(res.details.code, 'ANNOTATION_DRAFT_ONLY');
  assert.equal(env.calls.length, 0);

  // Overlapping label over product image must be rejected
  const overlapping = structuredClone(layout);
  overlapping.labels[0].box = { x: 220, y: 120, width: 150, height: 64 };
  assert.throws(() => validateAnnotation(overlapping, '600x360'), (e) => e.code === 'ANNOTATION_LABEL_OVERLAP');

  // Text overflow inside a too-small heading box must be rejected
  const overflow = structuredClone(layout);
  overflow.heading.box.height = 40;
  assert.throws(() => validateAnnotation(overflow, '600x360'), (e) => e.code === 'ANNOTATION_TEXT_OVERFLOW');

  const direct = await renderAnnotation(layout, '600x360', [
    { relative: 'inputs/front.png', buffer: prod, sha256: 'abc' },
  ]);
  assert.equal(direct.width, 600);
  assert.equal(direct.height, 360);
});

test('detail enforces product reference gate, stitches panels, publishes verified receipts, and is idempotent', async (t) => {
  const env = createTestEnv(t);
  fs.writeFileSync(path.join(env.dir, 'inputs', 'front.png'), await makePng(200, 300, { r: 20, g: 30, b: 40, alpha: 1 }));
  fs.writeFileSync(path.join(env.dir, 'inputs', 'side.png'), await makePng(200, 300, { r: 60, g: 70, b: 80, alpha: 1 }));

  // 1. Inspect & preflight
  const inspected = await env.run('call-inspect', { action: 'inspect' });
  assert.equal(inspected.details.ok, true);
  assert.equal(inspected.details.pluginId, PLUGIN_ID);

  const pre = await env.run('call-pre', { action: 'preflight', referenceFiles: ['inputs/front.png'] });
  assert.equal(pre.details.status, 'preflight_passed');
  assert.equal(env.calls.length, 0);

  // 2. Missing product reference is rejected BEFORE any paid model call
  const missingRef = await env.run('call-missing', {
    action: 'detail',
    requestId: 'detail-missing-ref',
    size: '200x300',
    product: { name: 'Kettle' },
    panels: [
      { id: 'P01', prompt: 'Hero screen' },
      { id: 'P02', productReferenceMode: 'no-product', prompt: 'Spec table' },
    ],
  });
  assert.equal(missingRef.details.ok, false);
  assert.equal(missingRef.details.code, 'PRODUCT_REFERENCE_REQUIRED');
  assert.equal(env.calls.length, 0);

  // 3. Valid 3-panel detail run
  const detailInput = {
    action: 'detail',
    requestId: 'detail-v1',
    size: '200x300',
    referenceFiles: ['inputs/front.png'],
    product: { name: 'Ceramic Kettle' },
    panels: [
      { id: 'P01', prompt: 'Hero screen 1' },
      { id: 'P02', prompt: 'Side detail screen 2', referenceFiles: ['inputs/side.png'] },
      { id: 'P03', productReferenceMode: 'no-product', prompt: 'Text-only spec table screen 3' },
    ],
  };

  const detail = await env.run('call-detail-1', detailInput);
  assert.equal(detail.details.ok, true);
  assert.equal(detail.details.status, 'completed');
  assert.equal(detail.details.delivery.publicationStatus, 'published');
  assert.equal(detail.details.delivery.acceptanceStatus, 'ready_for_proposal');
  assert.equal(detail.details.delivery.code, 'HOST_MEDIA_PROOFS_VERIFIED');
  assert.equal(detail.details.delivery.fileCount, 4); // 1 long-image + 3 panels
  assert.equal(detail.details.longImage.width, 200);
  assert.equal(detail.details.longImage.height, 900);
  assert.equal(env.calls.length, 3);
  assert.deepEqual(env.calls[0].inputNames, ['front.png']);
  assert.deepEqual(env.calls[1].inputNames, ['side.png']);
  assert.deepEqual(env.calls[2].inputNames, []);

  // 4. Idempotent replay does NOT invoke provider again
  const replay = await env.run('call-detail-replay', detailInput);
  assert.equal(replay.details.ok, true);
  assert.equal(env.calls.length, 3);

  // 5. Conflicting input under same requestId is rejected
  const conflict = await env.run('call-detail-conflict', {
    ...detailInput,
    panels: detailInput.panels.map((p) => (p.id === 'P01' ? { ...p, prompt: 'Different prompt' } : p)),
  });
  assert.equal(conflict.details.ok, false);
  assert.equal(conflict.details.code, 'REQUEST_ID_CONFLICT');
  assert.equal(env.calls.length, 3);

  // 6. View panel returns base64 image block
  const viewed = await env.run('call-view', { action: 'view', requestId: 'detail-v1', panelId: 'P02' });
  assert.equal(viewed.details.ok, true);
  assert.equal(viewed.content.length, 2);
  assert.equal(viewed.content[1].type, 'image');
});

test('revise (regenerate & reuse) and collect preserve unchanged panels byte-for-byte', async (t) => {
  const env = createTestEnv(t);
  fs.writeFileSync(path.join(env.dir, 'inputs', 'front.png'), await makePng(200, 300));

  const base = await env.run('call-base', {
    action: 'detail',
    requestId: 'base-detail',
    size: '200x300',
    referenceFiles: ['inputs/front.png'],
    product: { name: 'Kettle' },
    panels: [
      { id: 'P01', prompt: 'Panel 1' },
      { id: 'P02', prompt: 'Panel 2' },
      { id: 'P03', productReferenceMode: 'no-product', prompt: 'Panel 3' },
    ],
  });
  assert.equal(base.details.ok, true);
  assert.equal(env.calls.length, 3);

  // Surgical revise via prompt: only P02 regenerates, inheriting front.png + original P02
  const revPrompt = await env.run('call-rev-1', {
    action: 'revise',
    requestId: 'rev-prompt-v2',
    baseRequestId: 'base-detail',
    replacements: [{ panelId: 'P02', prompt: 'Fix headline typo on P02 only' }],
  });
  assert.equal(revPrompt.details.ok, true);
  assert.equal(revPrompt.details.delivery.code, 'HOST_MEDIA_PROOFS_VERIFIED');
  assert.equal(env.calls.length, 4);
  assert.deepEqual(env.calls[3].inputNames, ['tool-output-P02.png', 'front.png']);

  // Verify P01 and P03 hashes are identical between base and rev-prompt-v2
  const baseManifest = JSON.parse(fs.readFileSync(path.join(env.dir, base.details.delivery.manifest.relativePath), 'utf8'));
  const revManifest = JSON.parse(fs.readFileSync(path.join(env.dir, revPrompt.details.delivery.manifest.relativePath), 'utf8'));
  const shaOf = (m, id) => m.files.find((f) => f.panelId === id).sha256;
  assert.equal(shaOf(baseManifest, 'P01'), shaOf(revManifest, 'P01'));
  assert.notEqual(shaOf(baseManifest, 'P02'), shaOf(revManifest, 'P02'));
  assert.equal(shaOf(baseManifest, 'P03'), shaOf(revManifest, 'P03'));

  // Standalone fixed single image + revise via sourceRequestId (zero model calls during revise)
  const fixedP01 = await env.run('call-fix-p01', {
    action: 'generate',
    requestId: 'p01-fixed',
    prompt: 'Fixed hero panel',
    referenceFiles: ['inputs/front.png'],
    size: '200x300',
  });
  assert.equal(fixedP01.details.ok, true);
  assert.equal(env.calls.length, 5);

  const revReuse = await env.run('call-rev-2', {
    action: 'revise',
    requestId: 'rev-reuse-v3',
    baseRequestId: 'rev-prompt-v2',
    replacements: [{ panelId: 'P01', sourceRequestId: 'p01-fixed' }],
  });
  assert.equal(revReuse.details.ok, true);
  assert.equal(env.calls.length, 5); // Zero extra model calls

  // Cross-request collect combining single image + panels from two detail tasks
  const collected = await env.run('call-collect', {
    action: 'collect',
    requestId: 'collected-final',
    sources: [
      { id: 'S01', requestId: 'p01-fixed' },
      { id: 'S02', requestId: 'rev-prompt-v2', panelId: 'P02' },
      { id: 'S03', requestId: 'base-detail', panelId: 'P03' },
    ],
  });
  assert.equal(collected.details.ok, true);
  assert.equal(collected.details.delivery.code, 'HOST_MEDIA_PROOFS_VERIFIED');
  assert.equal(collected.details.longImage.height, 900);
  assert.equal(env.calls.length, 5);
});

test('boundedPublicDetails strictly caps output to 8 KiB while retaining manifest reference', () => {
  const hugeFiles = Array.from({ length: 20 }, (_, i) => ({
    role: 'panel',
    panelId: `P${String(i + 1).padStart(2, '0')}`,
    path: `/very/long/path/to/outputs/agent/session/request/panel-${i + 1}.png`,
    relativePath: `outputs/agent/0123456789abcdef/fedcba9876543210/P${String(i + 1).padStart(2, '0')}-1.png`,
    sha256: 'a'.repeat(64),
    byteLength: 1_234_567,
    mimeType: 'image/png',
    width: 1024,
    height: 1536,
    mediaReceiptId: 'b'.repeat(64),
    mediaAttemptId: 'c'.repeat(64),
  }));
  const record = {
    ok: true,
    kind: 'detail',
    version: '1.0.0',
    status: 'completed',
    requestId: 'huge-20-screen-detail',
    receiptPath: '/tmp/receipt.json',
    panels: hugeFiles.map((f) => ({ id: f.panelId, status: 'completed', requestId: `child-${f.panelId}` })),
    delivery: {
      schemaVersion: 1,
      generationStatus: 'completed',
      publicationStatus: 'published',
      acceptanceStatus: 'ready_for_proposal',
      code: 'HOST_MEDIA_PROOFS_VERIFIED',
      primary: hugeFiles[0],
      files: hugeFiles,
      manifest: {
        relativePath: 'outputs/agent/0123456789abcdef/fedcba9876543210/delivery.json',
        sha256: 'd'.repeat(64),
        byteLength: 9999,
      },
    },
    media: {
      attachments: hugeFiles.map((f) => ({
        type: 'image',
        path: f.path,
        mimeType: f.mimeType,
        name: `${f.panelId}-1.png`,
        sizeBytes: f.byteLength,
        width: f.width,
        height: f.height,
      })),
    },
  };

  const projected = boundedPublicDetails(record);
  assert.ok(Buffer.byteLength(JSON.stringify(projected), 'utf8') <= PUBLIC_DETAILS_LIMIT);
  assert.equal(projected.delivery.manifestOnly, true);
  assert.equal(projected.delivery.fileCount, 20);
  assert.equal(projected.delivery.manifest.relativePath, record.delivery.manifest.relativePath);
});
