import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { imageInfo } from './media.mjs';
import { createWorkspaceAuthority, resolveOutputRoot, safeReferencePath, within } from './workspace-authority.mjs';
import { boundedPublicDetails, publicResultText } from './public-result.mjs';
import { completeHostPublication } from './host-publication.mjs';
import { validateAnnotation } from './annotations.mjs';

const active = new Set();
const sha = (value) => createHash('sha256').update(value).digest('hex');
const fail = (code, message) => Object.assign(new Error(message), { code });
const allowed = new Set([
  'action',
  'requestId',
  'prompt',
  'referenceFiles',
  'model',
  'size',
  'aspectRatio',
  'product',
  'panels',
  'sourceRequestIds',
  'panelId',
  'sources',
  'baseRequestId',
  'replacements',
  'annotationLayout',
]);
const idPattern = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
const agentIdPattern = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/;
const now = () => new Date().toISOString();

export const PLUGIN_ID = 'ecom-visual-image';
export const VERSION = '1.0.0';
const RUNS_DIR = 'ecom-visual-runs';

function validId(value) {
  return typeof value === 'string' && idPattern.test(value);
}

function panelReferenceMode(panel) {
  const mode = panel.productReferenceMode ?? 'required';
  const id = panel.panelId ?? panel.id;
  if (!['required', 'no-product', 'confirmed-text-only'].includes(mode)) {
    throw fail('INVALID_PRODUCT_REFERENCE_MODE', `分屏 ${id} 的商品参考图模式无效。`);
  }
  if (mode === 'confirmed-text-only' && panel.referenceFiles?.length) {
    throw fail('INVALID_PRODUCT_REFERENCE_MODE', `分屏 ${id} 已选纯文生图，请移除本屏参考图。`);
  }
  return mode;
}

function requireProductReferences(panels) {
  const missing = panels
    .filter(({ panel, references }) => panelReferenceMode(panel) === 'required' && !references.length)
    .map(({ panel }) => panel.panelId ?? panel.id);
  if (missing.length) {
    throw fail(
      'PRODUCT_REFERENCE_REQUIRED',
      `缺少适用商品参考图的分屏：${missing.join('、')}。请先填入已有授权商品图；确实缺图时，请向用户补图或确认受影响屏可纯文生图（商品外观可能与实物不一致）。`,
    );
  }
}

function productReferences(panel, defaults = []) {
  const mode = panelReferenceMode(panel);
  if (mode === 'confirmed-text-only') return [];
  return panel.referenceFiles ?? (mode === 'required' ? defaults : []);
}

function loadPanelReferences(loadReferences, request, panelId) {
  try {
    return loadReferences(request);
  } catch (error) {
    if (
      !['ENOENT', 'ENOTDIR', 'INVALID_REFERENCE_IMAGE', 'REFERENCE_OUTSIDE_POLICY', 'REFERENCE_SOURCE_CHANGED'].includes(
        error.code,
      )
    ) {
      throw error;
    }
    throw fail('PRODUCT_REFERENCE_UNAVAILABLE', `分屏 ${panelId} 的参考图不可用。请核对原图路径和本次授权，必要时请补图。`);
  }
}

function readBytes(file, limit = 32 * 1024 * 1024) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW);
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > limit) throw fail('INVALID_FILE', '文件类型或大小不符合限制。');
    return fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}

function atomic(file, data) {
  const tmp = file + '.' + randomUUID() + '.tmp';
  const fd = fs.openSync(tmp, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function json(file, value) {
  atomic(file, JSON.stringify(value, null, 2) + '\n');
}

function folder(base, name) {
  const dir = path.join(base, name);
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
  }
  if (fs.lstatSync(dir).isSymbolicLink() || !fs.statSync(dir).isDirectory() || !within(base, fs.realpathSync(dir))) {
    throw fail('UNSAFE_OUTPUT_PATH', '输出目录存在不允许的重定向。');
  }
  return dir;
}

function panelRequest(input, panel) {
  return {
    action: 'generate',
    requestId: 'd_' + sha(input.requestId).slice(0, 24) + '_' + sha(panel.id).slice(0, 24),
    prompt: panel.prompt,
    referenceFiles: productReferences(panel, input.referenceFiles),
    size: panel.size ?? input.size ?? '1024x1536',
    ...(input.model ? { model: input.model } : {}),
    ...(panel.aspectRatio ?? input.aspectRatio ? { aspectRatio: panel.aspectRatio ?? input.aspectRatio } : {}),
  };
}

function validate(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some((k) => !allowed.has(k))) {
    throw fail('INVALID_INPUT', '存在未知参数或参数不是对象。');
  }
  if (
    !['inspect', 'preflight', 'generate', 'annotate', 'detail', 'assemble', 'status', 'deliver', 'collect', 'revise', 'view'].includes(
      input.action,
    )
  ) {
    throw fail('INVALID_ACTION', '未知 action。');
  }
  if (input.annotationLayout !== undefined && input.action !== 'annotate') {
    throw fail('INVALID_INPUT', '顶层 annotationLayout 仅用于内部标注草稿 annotate。');
  }
  if (input.action === 'inspect') {
    if (Object.keys(input).some((k) => k !== 'action')) throw fail('INVALID_INPUT', 'inspect 仅接受 action。');
    return;
  }
  if (
    input.referenceFiles !== undefined &&
    (!Array.isArray(input.referenceFiles) ||
      input.referenceFiles.length > 5 ||
      input.referenceFiles.some(
        (p) =>
          typeof p !== 'string' ||
          !p ||
          p.length > 1500 ||
          path.isAbsolute(p) ||
          p.split('/').some((v) => !v || v.startsWith('.')) ||
          /[\\\u0000-\u001f\u007f:*?"<>|]/.test(p),
      ))
  ) {
    throw fail(
      'INVALID_REFERENCES',
      '最多 5 张参考图，必须使用当前授权范围内的相对路径；不接受绝对路径、URL、资产 URI 或跨目录引用。',
    );
  }
  if (input.action === 'preflight') {
    if (Object.keys(input).some((k) => !['action', 'referenceFiles'].includes(k)) || !input.referenceFiles?.length) {
      throw fail('INVALID_INPUT', 'preflight 仅接受 action 和 1–5 张 referenceFiles；不会生图或创建任务。');
    }
    return;
  }
  if (!validId(input.requestId)) {
    throw fail('INVALID_REQUEST_ID', 'requestId 需要 1–64 位字母、数字、下划线或短横线。');
  }
  if (['status', 'assemble', 'deliver', 'view'].includes(input.action)) {
    if (
      Object.keys(input).some((k) => !['action', 'requestId', ...(input.action === 'view' ? ['panelId'] : [])].includes(k)) ||
      (input.panelId !== undefined && !validId(input.panelId))
    ) {
      throw fail('INVALID_INPUT', '恢复/查看仅接受当前 requestId 和可选合法 panelId。');
    }
    return;
  }
  if (input.action === 'annotate') {
    if (Object.keys(input).some((k) => !['action', 'requestId', 'size', 'annotationLayout'].includes(k))) {
      throw fail('INVALID_ANNOTATION', '本地标注仅接受 requestId、size、annotationLayout。');
    }
    validateAnnotation(input.annotationLayout, input.size);
    validate({ action: 'preflight', referenceFiles: input.annotationLayout.images.map((i) => i.file) });
    return;
  }
  if (input.action === 'collect') {
    if (
      Object.keys(input).some((k) => !['action', 'requestId', 'sourceRequestIds', 'sources'].includes(k)) ||
      (input.sourceRequestIds !== undefined) === (input.sources !== undefined)
    ) {
      throw fail('INVALID_INPUT', 'collect 需要 sourceRequestIds 或 sources，二者选一。');
    }
    if (input.sourceRequestIds !== undefined) {
      if (
        !Array.isArray(input.sourceRequestIds) ||
        input.sourceRequestIds.length < 2 ||
        input.sourceRequestIds.length > 20 ||
        input.sourceRequestIds.some((id) => !validId(id) || id === input.requestId) ||
        new Set(input.sourceRequestIds).size !== input.sourceRequestIds.length
      ) {
        throw fail('INVALID_INPUT', 'collect 需要 2–20 个同会话已完成单图 requestId，按拼接顺序列出。');
      }
    } else {
      if (
        !Array.isArray(input.sources) ||
        input.sources.length < 2 ||
        input.sources.length > 20 ||
        input.sources.some(
          (s) =>
            !s ||
            typeof s !== 'object' ||
            Array.isArray(s) ||
            Object.keys(s).some((k) => !['id', 'requestId', 'panelId'].includes(k)) ||
            !validId(s.id) ||
            !validId(s.requestId) ||
            s.requestId === input.requestId ||
            (s.panelId !== undefined && !validId(s.panelId)),
        ) ||
        new Set(input.sources.map((s) => s.id)).size !== input.sources.length
      ) {
        throw fail('INVALID_INPUT', 'sources 需要 2–20 个有唯一 id 的图片来源；多屏来源须指定 panelId。');
      }
    }
    return;
  }
  if (input.action === 'revise') {
    if (
      Object.keys(input).some((k) => !['action', 'requestId', 'baseRequestId', 'replacements'].includes(k)) ||
      !validId(input.baseRequestId) ||
      input.baseRequestId === input.requestId ||
      !Array.isArray(input.replacements) ||
      input.replacements.length < 1 ||
      input.replacements.length > 20 ||
      JSON.stringify(input).length > 262_144
    ) {
      throw fail('INVALID_REVISION', 'revise 需要新 requestId、原 baseRequestId 和 1–20 个 replacements。');
    }
    const ids = new Set();
    for (const r of input.replacements) {
      if (
        !r ||
        typeof r !== 'object' ||
        Array.isArray(r) ||
        Object.keys(r).some(
          (k) => !['panelId', 'sourceRequestId', 'sourcePanelId', 'prompt', 'referenceFiles', 'model', 'annotationLayout', 'productReferenceMode'].includes(k),
        ) ||
        !validId(r.panelId) ||
        ids.has(r.panelId)
      ) {
        throw fail('INVALID_REVISION', '替换项须有唯一合法 panelId。');
      }
      ids.add(r.panelId);
      if (r.annotationLayout !== undefined) {
        throw fail('DETAIL_IMAGE_API_REQUIRED', `商详分屏 ${r.panelId} 的重做必须调用授权生图 API。`);
      }
      if (r.sourceRequestId !== undefined) {
        if (
          !validId(r.sourceRequestId) ||
          r.sourceRequestId === input.requestId ||
          (r.sourcePanelId !== undefined && !validId(r.sourcePanelId)) ||
          ['prompt', 'referenceFiles', 'model', 'productReferenceMode'].some((k) => r[k] !== undefined)
        ) {
          throw fail('INVALID_REVISION', '已有修正版用 sourceRequestId 和可选 sourcePanelId，不同时传生图/标注参数。');
        }
      } else {
        if (r.sourcePanelId !== undefined) throw fail('INVALID_REVISION', 'sourcePanelId 需要 sourceRequestId。');
        panelReferenceMode(r);
        validate({
          action: 'generate',
          requestId: 'revision-validation',
          prompt: r.prompt,
          ...(r.referenceFiles !== undefined ? { referenceFiles: r.referenceFiles } : {}),
          ...(r.model !== undefined ? { model: r.model } : {}),
        });
      }
    }
    return;
  }
  if (input.sources !== undefined || input.baseRequestId !== undefined || input.replacements !== undefined) {
    throw fail('INVALID_INPUT', 'sources 仅用于 collect；baseRequestId/replacements 仅用于 revise。');
  }
  if (input.sourceRequestIds !== undefined || input.panelId !== undefined) {
    throw fail('INVALID_INPUT', 'sourceRequestIds 仅用于 collect；panelId 仅用于 view。');
  }
  if (input.action === 'detail') {
    if (
      input.prompt !== undefined ||
      !input.product ||
      typeof input.product !== 'object' ||
      Array.isArray(input.product) ||
      !Array.isArray(input.panels) ||
      input.panels.length < 2 ||
      input.panels.length > 20 ||
      JSON.stringify(input).length > 262_144
    ) {
      throw fail('INVALID_DETAIL', 'detail 需要 product 和 2–20 个独立 panels，总输入最多 256 Ki 字符。');
    }
    const ids = new Set();
    for (const panel of input.panels) {
      if (
        !panel ||
        typeof panel !== 'object' ||
        Object.keys(panel).some(
          (k) => !['id', 'prompt', 'referenceFiles', 'size', 'aspectRatio', 'annotationLayout', 'productReferenceMode'].includes(k),
        ) ||
        !validId(panel.id) ||
        ids.has(panel.id)
      ) {
        throw fail('INVALID_PANELS', '每屏须有唯一合法 id 和完整 prompt。');
      }
      if (panel.annotationLayout !== undefined) {
        throw fail('DETAIL_IMAGE_API_REQUIRED', `商详分屏 ${panel.id} 必须调用授权生图 API。`);
      }
      ids.add(panel.id);
      validate(panelRequest(input, panel));
    }
    return;
  }
  if (input.product !== undefined || input.panels !== undefined) {
    throw fail('INVALID_INPUT', 'product/panels 仅用于 detail。');
  }
  if (typeof input.prompt !== 'string' || !input.prompt.trim() || input.prompt.length > 16_000) {
    throw fail('INVALID_PROMPT', '完整提示词不能为空，且最多 16000 个 UTF-16 字符；超出时请拆屏，不会自动截断。');
  }
  if (input.model !== undefined && (typeof input.model !== 'string' || !input.model.trim() || input.model.length > 200)) {
    throw fail('INVALID_MODEL', 'model 必须是有效的 provider 内模型 ID。');
  }
  if (input.size !== undefined && (typeof input.size !== 'string' || !/^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$/.test(input.size))) {
    throw fail('INVALID_SIZE', 'size 格式为宽x高。');
  }
  if (
    input.aspectRatio !== undefined &&
    (typeof input.aspectRatio !== 'string' || !/^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$/.test(input.aspectRatio))
  ) {
    throw fail('INVALID_ASPECT_RATIO', 'aspectRatio 格式为宽:高。');
  }
}

function scope(ctx, config, create) {
  if (!ctx.agentId || !agentIdPattern.test(ctx.agentId) || !ctx.sessionKey || !ctx.sessionId) {
    throw fail('MISSING_CONTEXT', '缺少宿主提供的合法 Agent/会话身份。');
  }
  const root = resolveOutputRoot(ctx, config, create);
  if (!root) return null;
  const bucket = sha(JSON.stringify([ctx.agentId, ctx.sessionKey, ctx.sessionId])).slice(0, 32);
  if (create) return folder(folder(root, RUNS_DIR), bucket);

  let target = root;
  for (const part of [RUNS_DIR, bucket]) {
    target = path.join(target, part);
    if (!fs.existsSync(target)) return null;
    if (fs.lstatSync(target).isSymbolicLink() || !fs.statSync(target).isDirectory() || !within(root, fs.realpathSync(target))) {
      throw fail('UNSAFE_OUTPUT_PATH', '任务目录存在越界或符号链接。');
    }
  }
  return target;
}

function providers(api, cfg, ctx) {
  const runtime = api.runtime?.imageGeneration;
  if (typeof runtime?.listProviders !== 'function') {
    throw fail('MISSING_IMAGE_RUNTIME', '宿主未提供公开 imageGeneration provider 接口。');
  }
  return runtime
    .listProviders({ config: cfg })
    .filter((p) => typeof p.generateImage === 'function' && (!p.isConfigured || p.isConfigured({ cfg, agentDir: ctx.agentDir })));
}

function choose(list, config) {
  const matches = config.providerId ? list.filter((p) => p.id === config.providerId) : list;
  if (!matches.length) throw fail('NO_PROVIDER', '没有可用生图 provider；使用 inspect 核对宿主配置。');
  if (matches.length !== 1) throw fail('AMBIGUOUS_PROVIDER', '有多个生图 provider，请在插件配置中明确 providerId。');
  return matches[0];
}

function preflight(provider, input, model, refs, panelId) {
  const cap = refs.length ? provider.capabilities?.edit : provider.capabilities?.generate;
  if (!cap || (refs.length && !cap.enabled)) {
    throw fail('REFERENCES_UNSUPPORTED', `${panelId ? `分屏 ${panelId}：` : ''}选定生图 API 不支持所需生图方式或参考图。`);
  }
  const count =
    cap.maxInputImagesByModel?.[model] ??
    Object.entries(cap.maxInputImagesByModelPrefix || {})
      .sort((a, b) => b[0].length - a[0].length)
      .find(([p]) => model.startsWith(p))?.[1] ??
    cap.maxInputImages ??
    5;
  if (refs.length > count) {
    throw fail('TOO_MANY_REFERENCES', '参考图数量超过选定 provider 的声明限制。');
  }
  const geometry = provider.capabilities?.geometry || {};
  for (const [key, plural, support] of [
    ['size', 'sizes', 'supportsSize'],
    ['aspectRatio', 'aspectRatios', 'supportsAspectRatio'],
  ]) {
    const value = input[key];
    if (value === undefined) continue;
    const values = geometry[plural + 'ByModel']?.[model] ?? cap[plural] ?? (refs.length ? undefined : geometry[plural]);
    if (cap[support] === false || (Array.isArray(values) && !values.includes(value))) {
      throw fail('UNSUPPORTED_GEOMETRY', `${key} 不在 provider 支持范围内；请用 inspect 核对。`);
    }
  }
  if (input.size && input.aspectRatio) {
    const [w, h] = input.size.split('x').map(Number);
    const [a, b] = input.aspectRatio.split(':').map(Number);
    if (w * b !== h * a) throw fail('CONFLICTING_GEOMETRY', 'size 与 aspectRatio 不一致。');
  }
}

function getRecord(dir) {
  return JSON.parse(readBytes(path.join(dir, 'receipt.json'), 1024 * 1024).toString('utf8'));
}

function response(details, images = []) {
  details = boundedPublicDetails(details);
  const text = publicResultText(details);
  return { content: [{ type: 'text', text }, ...images], details };
}

function annotationStatus(record) {
  return response({
    ok: record.status === 'completed',
    status: 'draft',
    requestId: record.requestId,
    receiptPath: record.receiptPath,
    images: record.images,
    code: 'ANNOTATION_DRAFT_ONLY',
    message: '本地结构标注草稿已完成并保存到任务目录；商详正式交付图片请使用授权生图 API。',
  });
}

function providerGenerated(record) {
  return record.status === 'completed' && record.renderMode !== 'annotation' && typeof record.provider === 'string' && record.provider.length > 0;
}

function progressStatus(dir, record) {
  const interrupted = record.status === 'running' && !active.has(dir);
  return response({
    ok: record.ok,
    kind: record.kind,
    version: record.version,
    requestId: record.requestId,
    status: interrupted ? 'unknown' : record.status,
    code: interrupted ? 'INTERRUPTED_OUTCOME_UNKNOWN' : record.code,
    message: interrupted ? '原执行已中断，已完成图片保留在任务中。' : record.message,
    ...(record.panels ? { panelCount: record.panels.length, panels: record.panels.map(({ id, status, code }) => ({ id, status, code })) } : {}),
  });
}

function invalidOutput(record) {
  return response({
    ok: false,
    status: 'output_invalid',
    requestId: record.requestId,
    code: 'OUTPUT_VERIFICATION_FAILED',
    message: '图片或交付记录校验失败。',
  });
}

function checkedOutput(item) {
  const bytes = readBytes(item.path, 128 * 1024 * 1024);
  if (bytes.length !== item.bytes || sha(bytes) !== item.sha256) {
    throw fail('OUTPUT_VERIFICATION_FAILED', '已保存图片发生变化，未重新生图。');
  }
  if (item.projectPath && sha(readBytes(item.projectPath, 128 * 1024 * 1024)) !== item.sha256) {
    throw fail('OUTPUT_VERIFICATION_FAILED', '本项目交付图片发生变化，未重新生图。');
  }
  imageInfo(bytes);
  return bytes;
}

function expectedPublishRoot(authority, ctx, config) {
  if (authority.publishRoot) return fs.realpathSync(authority.publishRoot);
  return resolveOutputRoot(ctx, config, false) || fs.realpathSync(authority.root);
}

function verifyRecordPaths(dir, record, authority, ctx, config) {
  const allowedRoot = dir;
  const items =
    record.kind === 'detail'
      ? [...(record.longImage ? [record.longImage] : []), ...record.panels.flatMap((p) => p.images || [])]
      : record.images || [];
  const pubRoot = expectedPublishRoot(authority, ctx, config);

  for (const item of items) {
    if (!within(allowedRoot, item.path)) throw fail('OUTPUT_VERIFICATION_FAILED', '存档输出不在当前任务范围内。');
    const rel = path.relative(allowedRoot, item.path);
    safeReferencePath(allowedRoot, rel);
    if (item.projectPath) {
      const root = record.outputAuthority?.root || pubRoot;
      if (!root || root !== pubRoot || path.join(root, item.relativePath || '') !== item.projectPath) {
        throw fail('OUTPUT_VERIFICATION_FAILED', '项目输出归属不符。');
      }
      safeReferencePath(root, item.relativePath);
    }
    checkedOutput(item);
  }

  if (record.delivery?.publicationStatus === 'published' && record.outputAuthority?.root) {
    const root = record.outputAuthority.root;
    if (root !== pubRoot) throw fail('OUTPUT_VERIFICATION_FAILED', '成果发布所属目录已变化。');
    for (const file of record.delivery?.files || []) {
      const target = safeReferencePath(root, file.relativePath);
      const bytes = readBytes(target, 128 * 1024 * 1024);
      const info = imageInfo(bytes);
      if (
        target !== file.path ||
        sha(bytes) !== file.sha256 ||
        bytes.length !== file.byteLength ||
        info.width !== file.width ||
        info.height !== file.height ||
        info.mimeType !== file.mimeType
      ) {
        throw fail('OUTPUT_VERIFICATION_FAILED', '已发布成果或预览发生变化。');
      }
    }
    const manifest = record.delivery?.manifest;
    if (!manifest) throw fail('OUTPUT_VERIFICATION_FAILED', '已发布清单缺失。');
    const bytes = readBytes(safeReferencePath(root, manifest.relativePath), 1024 * 1024);
    if (bytes.length !== manifest.byteLength || sha(bytes) !== manifest.sha256) {
      throw fail('OUTPUT_VERIFICATION_FAILED', '已发布清单发生变化。');
    }
  }
}

function attachmentsFor(record) {
  return record.delivery?.publicationStatus === 'published'
    ? (record.delivery.files || []).map((file) => ({
        type: 'image',
        path: file.path,
        mimeType: file.mimeType,
        name: path.basename(file.relativePath),
        sizeBytes: file.byteLength,
        width: file.width,
        height: file.height,
      }))
    : [];
}

function status(dir, record, authority, ctx, config) {
  if (record.renderMode === 'annotation') return annotationStatus(record);
  if (record.status !== 'completed') return progressStatus(dir, record);
  assertMediaOrigin(dir, record, authority, ctx, config);
  try {
    verifyRecordPaths(dir, record, authority, ctx, config);
  } catch {
    return invalidOutput(record);
  }
  return response({ ...record, media: { attachments: attachmentsFor(record) } });
}

async function assembleDetail(dir, record, authority, ctx, config) {
  if (record.panels.some((p) => p.status !== 'completed' || p.images?.length !== 1)) {
    throw fail('PANELS_INCOMPLETE', '分屏未齐；已成功的屏保留，未知任务不自动重试。');
  }
  assertPanelOrigins(dir, record, authority, ctx, config);
  authority.assertCurrent();
  const { composePanels } = await import('./compose.mjs');
  const combined = await composePanels(record.panels.map((p) => checkedOutput(p.images[0])));
  authority.assertCurrent();
  const file = path.join(dir, 'long-image.png');
  atomic(file, combined.buffer);
  record.longImage = {
    path: file,
    sha256: sha(combined.buffer),
    bytes: combined.buffer.length,
    width: combined.width,
    height: combined.height,
    mimeType: 'image/png',
  };
  record.mediaOrigin = 'image-api';
  record.status = 'completed';
  record.ok = true;
  record.updatedAt = now();
  record.message = '多屏生成及纵向拼接完成；图片内容由调用方或人工审阅核对。';
  json(record.receiptPath, record);
}

function outputItems(record) {
  return record.kind === 'detail'
    ? [
        ...(record.longImage ? [{ item: record.longImage, name: 'long-image.png', role: 'long-image' }] : []),
        ...record.panels.flatMap((p) =>
          (p.images || []).map((item, i) => ({
            item,
            name: `${p.id}-${i + 1}.${imageInfo(checkedOutput(item)).extension}`,
            role: 'panel',
            panelId: p.id,
          })),
        ),
      ]
    : (record.images || []).map((item, i) => ({
        item,
        name: `image-${i + 1}.${imageInfo(checkedOutput(item)).extension}`,
        role: 'image',
      }));
}

function manifestFor(record, files, publicationStatus, hasPublicationHost) {
  const readyLocal = publicationStatus === 'published' && !hasPublicationHost;
  return {
    schemaVersion: 1,
    requestId: record.requestId,
    generationStatus: record.status,
    ...(record.revision ? { revision: record.revision } : {}),
    ...(record.assemblySources ? { assemblySources: record.assemblySources } : {}),
    publicationStatus,
    acceptanceStatus: readyLocal ? 'published_local' : 'blocked',
    code:
      publicationStatus === 'published'
        ? hasPublicationHost
          ? 'HOST_MEDIA_RECEIPT_PENDING'
          : 'LOCAL_DELIVERY_PUBLISHED'
        : 'PROJECT_PUBLICATION_REQUIRED',
    primary: files.find((f) => f.role === 'long-image') || files[0] || null,
    files,
    message:
      publicationStatus === 'published'
        ? hasPublicationHost
          ? '项目图片和交付清单已保存，等待媒体发布服务校验回执。'
          : '图片与交付清单 delivery.json 已保存到输出目录，可读取审阅与交付。'
        : '已有图片保留；成果发布尚未完成，未重新生图。',
  };
}

function publishOutputs(dir, record, authority, ctx, config) {
  if (record.status !== 'completed') return;
  assertMediaOrigin(dir, record, authority, ctx, config);
  verifyRecordPaths(dir, record, authority, ctx, config);
  const entries = outputItems(record);
  if (!entries.length) return;
  const hasPublicationHost = typeof ctx.imagePublicationHost?.invoke === 'function';

  try {
    authority.assertCurrent();
    const pubRoot = expectedPublishRoot(authority, ctx, config);
    const binding = { root: pubRoot, workspaceId: authority.workspaceId || null };
    if (record.outputAuthority && JSON.stringify(record.outputAuthority) !== JSON.stringify(binding)) {
      throw fail('OUTPUT_AUTHORITY_CHANGED', '原输出所属目录已变化，不转交其他目录。');
    }

    let dest = binding.root;
    for (const part of ['outputs', ctx.agentId, sha(ctx.sessionId).slice(0, 16)]) {
      dest = folder(dest, part);
    }
    const requestHash = sha(record.requestId).slice(0, 16);
    const publishedDirs = [...new Set(entries.filter((entry) => entry.item.projectPath).map((entry) => path.dirname(entry.item.projectPath)))];
    if (publishedDirs.length > 1 || publishedDirs.some((d) => path.dirname(d) !== dest || path.basename(d) !== requestHash)) {
      throw fail('OUTPUT_IDENTITY_CONFLICT', '已有项目输出目录不一致；保留原有成果。');
    }

    dest = folder(dest, requestHash);
    record.outputAuthority = binding;
    if (binding.workspaceId) record.workspaceId = binding.workspaceId;

    const files = [];
    for (const { item, name, role, panelId } of entries) {
      authority.assertCurrent();
      const target = path.join(dest, name);
      const bytes = checkedOutput(item);
      if (fs.existsSync(target)) {
        if (fs.lstatSync(target).isSymbolicLink() || sha(readBytes(target, 128 * 1024 * 1024)) !== item.sha256) {
          throw fail('OUTPUT_IDENTITY_CONFLICT', '输出目录已有不同内容；保留现有文件。');
        }
      } else {
        atomic(target, bytes);
      }
      authority.assertCurrent();
      item.projectPath = target;
      item.relativePath = path.relative(binding.root, target).split(path.sep).join('/');
      files.push({
        role,
        ...(panelId ? { panelId } : {}),
        path: target,
        relativePath: item.relativePath,
        sha256: item.sha256,
        byteLength: item.bytes,
        mimeType: item.mimeType,
        width: item.width,
        height: item.height,
      });
    }

    if (record.hostPublication?.status === 'published' && record.delivery?.acceptanceStatus === 'ready_for_proposal') {
      const prior = record.delivery.files?.filter((f) => f.role !== 'preview') || [];
      if (
        prior.length !== files.length ||
        files.some((f, i) =>
          ['relativePath', 'sha256', 'byteLength', 'role', 'panelId', 'width', 'height', 'mimeType'].some((k) => f[k] !== prior[i]?.[k]),
        )
      ) {
        throw fail('OUTPUT_VERIFICATION_FAILED', '已发布图片集合与原任务不一致。');
      }
      authority.assertCurrent();
      return;
    }

    const delivery = manifestFor(record, files, 'published', hasPublicationHost);
    const bytes = Buffer.from(JSON.stringify(delivery, null, 2) + '\n');
    const file = path.join(dest, 'delivery.json');
    if (fs.existsSync(file) && fs.lstatSync(file).isSymbolicLink()) {
      throw fail('UNSAFE_OUTPUT_PATH', '交付清单不能是符号链接。');
    }
    authority.assertCurrent();
    atomic(file, bytes);
    authority.assertCurrent();
    record.delivery = {
      ...delivery,
      manifest: {
        relativePath: path.relative(binding.root, file).split(path.sep).join('/'),
        sha256: sha(bytes),
        byteLength: bytes.length,
      },
    };
  } catch (e) {
    record.delivery = {
      ...manifestFor(record, [], 'pending', hasPublicationHost),
      code: /^[A-Z_]+$/.test(e.code || '') ? e.code : 'PROJECT_PUBLICATION_FAILED',
    };
  }
  record.updatedAt = now();
  json(record.receiptPath, record);
}

async function viewOutput(dir, record, input, authority, ctx, config) {
  assertMediaOrigin(dir, record, authority, ctx, config);
  verifyRecordPaths(dir, record, authority, ctx, config);
  authority.assertCurrent();
  const item = input.panelId
    ? record.panels?.find((p) => p.id === input.panelId)?.images?.[0]
    : record.longImage || record.images?.[0];
  if (!item) throw fail('IMAGE_NOT_FOUND', '原任务没有指定的已完成图片。');

  let bytes = checkedOutput(item);
  let mimeType = item.mimeType;
  let preview = false;
  if (bytes.length > 10 * 1024 * 1024) {
    const { reviewPreview } = await import('./compose.mjs');
    bytes = await reviewPreview(bytes);
    mimeType = 'image/jpeg';
    preview = true;
    authority.assertCurrent();
    atomic(path.join(dir, 'review-' + item.sha256.slice(0, 16) + '.jpg'), bytes);
  }
  const info = imageInfo(bytes);
  authority.assertCurrent();
  return response(
    {
      ok: true,
      status: 'view',
      requestId: record.requestId,
      panelId: input.panelId || null,
      source: {
        relativePath: item.relativePath || null,
        sha256: item.sha256,
        byteLength: item.bytes,
        width: item.width,
        height: item.height,
      },
      preview,
      width: info.width,
      height: info.height,
      message: preview ? '这是审阅缩略图；交付原图未改动。' : '已读取实际图片。',
    },
    [{ type: 'image', data: bytes.toString('base64'), mimeType }],
  );
}

function savedTask(base, id, authority, ctx, config) {
  const dir = path.join(base, id);
  if (!fs.existsSync(dir)) throw fail('NOT_FOUND', '当前 Agent/会话缺少指定来源任务。');
  if (fs.lstatSync(dir).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '源任务不能是符号链接。');
  const record = getRecord(dir);
  verifyRecordPaths(dir, record, authority, ctx, config);
  if (record.status !== 'completed') throw fail('PANELS_INCOMPLETE', '来源任务尚未完成；不自动重生或重试。');
  return { dir, record };
}

function savedImage(base, selector, authority, ctx, config) {
  const { dir, record } = savedTask(base, selector.requestId, authority, ctx, config);
  let item;
  let panel;
  if (record.kind === 'detail') {
    if (!selector.panelId) throw fail('SOURCE_PANEL_REQUIRED', '多屏来源须显式指定 panelId，不能把整条长图当作分屏。');
    panel = record.panels.find((p) => p.id === selector.panelId);
    if (panel?.status !== 'completed' || panel.images?.length !== 1) {
      throw fail('SOURCE_PANEL_NOT_FOUND', '来源没有指定的已完成分屏。');
    }
    item = panel.images[0];
  } else {
    if (selector.panelId !== undefined || record.images?.length !== 1) {
      throw fail('INVALID_SOURCE', '单图来源不能指定 panelId，且须恰好一张图片。');
    }
    item = record.images[0];
  }
  const bytes = checkedOutput(item);
  const info = imageInfo(bytes);
  if (info.width !== item.width || info.height !== item.height || info.mimeType !== item.mimeType) {
    throw fail('OUTPUT_VERIFICATION_FAILED', '来源图片尺寸或类型与存档不符。');
  }
  return {
    item,
    bytes,
    dir,
    record,
    panel,
    source: { requestId: selector.requestId, ...(selector.panelId ? { panelId: selector.panelId } : {}), sha256: item.sha256 },
  };
}

function generationOrigin(base, image, authority, ctx, config) {
  const visited = new Set();
  if (image.panel?.renderMode === 'annotation') return null;
  while (image.panel?.source) {
    const { requestId, panelId, sha256 } = image.panel.source;
    const key = JSON.stringify([requestId, panelId]);
    if (visited.has(key)) throw fail('OUTPUT_VERIFICATION_FAILED', '来源分屏记录形成循环。');
    visited.add(key);
    const source = savedImage(base, { requestId, panelId }, authority, ctx, config);
    if (source.item.sha256 !== sha256 || source.item.sha256 !== image.item.sha256) {
      throw fail('OUTPUT_VERIFICATION_FAILED', '来源分屏与复用记录不一致。');
    }
    image = source;
    if (image.panel?.renderMode === 'annotation') return null;
  }
  if (!image.panel) return providerGenerated(image.record) ? { references: image.record.references?.map((ref) => ref.source) ?? [] } : null;
  if (!validId(image.panel.requestId)) return null;
  const childBase = path.join(image.dir, RUNS_DIR);
  if (!fs.existsSync(childBase)) return null;
  if (fs.lstatSync(childBase).isSymbolicLink()) throw fail('OUTPUT_VERIFICATION_FAILED', '分屏回执目录无效。');
  const childScope = path.join(childBase, path.basename(base));
  if (!fs.existsSync(path.join(childScope, image.panel.requestId))) return null;
  if (fs.lstatSync(childScope).isSymbolicLink()) throw fail('OUTPUT_VERIFICATION_FAILED', '分屏回执目录无效。');
  const child = savedTask(childScope, image.panel.requestId, authority, ctx, config).record;
  if (!providerGenerated(child) || child.images?.[0]?.sha256 !== image.item.sha256) return null;
  const references =
    image.panel.productReferenceFiles ?? (image.record.baseRequestId ? [] : child.references?.map((ref) => ref.source) ?? []);
  return { references };
}

function assertPanelOrigins(dir, record, authority, ctx, config) {
  if (record.mediaOrigin === 'image-api') return;
  const base = path.dirname(dir);
  for (const panel of record.panels) {
    if (!panel.images?.[0] || !generationOrigin(base, { dir, record, panel, item: panel.images[0] }, authority, ctx, config)) {
      throw fail('DETAIL_IMAGE_API_REQUIRED', `分屏 ${panel.id} 缺少已核实的生图 API 产物，请只替换受影响的分屏。`);
    }
  }
}

function assertMediaOrigin(dir, record, authority, ctx, config) {
  if (record.kind === 'detail') {
    if (record.status !== 'completed' || !record.longImage) {
      throw fail('DETAIL_NOT_READY', '全部分屏拼接完成后可读取或发布图片。');
    }
    assertPanelOrigins(dir, record, authority, ctx, config);
  } else if (!providerGenerated(record)) {
    throw fail('IMAGE_API_RESULT_REQUIRED', '图片须来自已完成的授权生图 API 请求。');
  }
}

function copyPanelImage(dir, id, source) {
  const info = imageInfo(source.bytes);
  const file = path.join(dir, `${id}-source-1.${info.extension}`);
  atomic(file, source.bytes);
  return { path: file, sha256: sha(source.bytes), bytes: source.bytes.length, ...info };
}

async function collectExisting(ctx, input, authority, config, signal) {
  const base = scope(ctx, config, false);
  if (!base) throw fail('NOT_FOUND', '当前会话没有已有图片任务。');
  const dir = path.join(base, input.requestId);
  const fingerprint = sha(JSON.stringify(input.sources ? { sources: input.sources } : { sourceRequestIds: input.sourceRequestIds }));
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '任务目录不能是符号链接。');
    const r = getRecord(dir);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '此 ID 已对应其他输入或不同分屏顺序。');
    publishOutputs(dir, r, authority, ctx, config);
    return status(dir, r, authority, ctx, config);
  }

  const selectors = input.sources || input.sourceRequestIds.map((id) => ({ id, requestId: id }));
  const sources = selectors.map((s) => {
    const source = savedImage(base, s, authority, ctx, config);
    if (!generationOrigin(base, source, authority, ctx, config)) {
      throw fail('DETAIL_IMAGE_API_REQUIRED', `分屏 ${s.id} 的来源须为已完成的生图 API 产物。`);
    }
    return source;
  });

  authority.assertCurrent();
  ctx.assertInputCommitAllowed?.();
  signal?.throwIfAborted();
  folder(base, input.requestId);

  const panels = selectors.map((s, i) => ({
    id: s.id,
    status: 'completed',
    requestId: s.requestId,
    source: sources[i].source,
    images: [copyPanelImage(dir, s.id, sources[i])],
  }));
  const record = {
    kind: 'detail',
    version: VERSION,
    ok: true,
    status: 'partial',
    requestId: input.requestId,
    fingerprint,
    ...(input.sourceRequestIds ? { sourceRequestIds: input.sourceRequestIds } : {}),
    assemblySources: panels.map((p) => ({ id: p.id, ...p.source })),
    createdAt: now(),
    updatedAt: now(),
    receiptPath: path.join(dir, 'receipt.json'),
    panels,
  };
  json(record.receiptPath, record);
  try {
    await assembleDetail(dir, record, authority, ctx, config);
  } catch (e) {
    record.code = e.code || 'ASSEMBLY_FAILED';
    record.message = '已有分屏保留，拼接未完成；未生图。';
    json(record.receiptPath, record);
  }
  publishOutputs(dir, record, authority, ctx, config);
  return status(dir, record, authority, ctx, config);
}

async function reviseDetail(api, ctx, input, signal, onUpdate, authority, loadReferences, cfg, config) {
  const base = scope(ctx, config, false);
  if (!base) throw fail('NOT_FOUND', '当前会话没有原多屏任务。');
  const dir = path.join(base, input.requestId);
  const fingerprint = sha(
    JSON.stringify({ input, providerId: input.replacements.some((r) => r.prompt !== undefined) ? config.providerId || '' : null }),
  );
  if (fs.existsSync(dir)) {
    if (fs.lstatSync(dir).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '任务目录不能是符号链接。');
    const r = getRecord(dir);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '修订 ID 已对应其他输入；请为新修订使用新 ID。');
    publishOutputs(dir, r, authority, ctx, config);
    return status(dir, r, authority, ctx, config);
  }

  const original = savedTask(base, input.baseRequestId, authority, ctx, config).record;
  if (original.kind !== 'detail' || original.panels.length < 2 || original.panels.length > 20) {
    throw fail('INVALID_DETAIL', 'baseRequestId 必须是已完成的 2–20 屏任务。');
  }
  const replacements = new Map(input.replacements.map((r) => [r.panelId, r]));
  if (input.replacements.some((r) => !original.panels.some((p) => p.id === r.panelId))) {
    throw fail('TARGET_PANEL_NOT_FOUND', '原任务中没有指定的替换 panelId。');
  }

  const plans = original.panels.map((p) => {
    const old = savedImage(base, { requestId: input.baseRequestId, panelId: p.id }, authority, ctx, config);
    const replacement = replacements.get(p.id);
    if (!replacement) {
      if (!generationOrigin(base, old, authority, ctx, config)) {
        throw fail('DETAIL_IMAGE_API_REQUIRED', `原分屏 ${p.id} 缺少已核实的生图 API 产物，请将它列入替换项。`);
      }
      return { id: p.id, source: old, mode: 'unchanged' };
    }
    if (replacement.sourceRequestId) {
      const source = savedImage(
        base,
        { requestId: replacement.sourceRequestId, ...(replacement.sourcePanelId ? { panelId: replacement.sourcePanelId } : {}) },
        authority,
        ctx,
        config,
      );
      if (!generationOrigin(base, source, authority, ctx, config)) {
        throw fail('DETAIL_IMAGE_API_REQUIRED', `商详分屏 ${p.id} 的替换来源须为已完成的生图 API 产物。`);
      }
      if (source.item.width !== old.item.width || source.item.height !== old.item.height) {
        throw fail('REPLACEMENT_SIZE_MISMATCH', '修正版尺寸须与被替换屏相同；不裁切、拉伸或重生。');
      }
      return { id: p.id, source, mode: 'reused' };
    }

    const mode = panelReferenceMode(replacement);
    const defaults =
      mode === 'required' && replacement.referenceFiles === undefined
        ? generationOrigin(base, old, authority, ctx, config)?.references ?? []
        : [];
    const references = productReferences(replacement, defaults);
    const request = {
      action: 'generate',
      requestId: panelRequest(input, { id: p.id, prompt: replacement.prompt }).requestId,
      prompt: replacement.prompt,
      referenceFiles: references,
      size: `${old.item.width}x${old.item.height}`,
      ...(replacement.model ? { model: replacement.model } : {}),
    };
    validate(request);
    const useOld = mode === 'required' && references.length < 5;
    if (useOld && old.bytes.length > 10 * 1024 * 1024) {
      throw fail('REFERENCE_TOO_LARGE', '原分屏超过 10 MiB 参考图限制；可传入已有修正版后复用替换。');
    }
    const owned = () => {
      if (!useOld) return [];
      authority.assertCurrent();
      const current = savedImage(base, { requestId: input.baseRequestId, panelId: p.id }, authority, ctx, config);
      if (current.item.sha256 !== old.item.sha256) {
        throw fail('REFERENCE_SOURCE_CHANGED', '原分屏在修订过程中发生变化，停止剩余调用。');
      }
      return [
        {
          relative: `tool-output-${p.id}.${imageInfo(current.bytes).extension}`,
          buffer: current.bytes,
          info: imageInfo(current.bytes),
          sha256: current.item.sha256,
        },
      ];
    };
    return { id: p.id, mode: 'generated', old, request, owned, panel: replacement, references };
  });

  const generated = plans.filter((p) => p.mode === 'generated');
  requireProductReferences(generated);
  if (generated.length) {
    const provider = choose(providers(api, cfg, ctx), config);
    for (const p of generated) {
      p.refs = [...p.owned(), ...loadPanelReferences(loadReferences, p.request, p.id)];
      if (p.refs.length > 5) throw fail('TOO_MANY_REFERENCES', `分屏 ${p.id} 修订最多使用 5 张参考图，含原分屏。`);
      preflight(provider, p.request, p.request.model ?? config.model ?? '', p.refs, p.id);
    }
  }

  authority.assertCurrent();
  ctx.assertInputCommitAllowed?.();
  signal?.throwIfAborted();
  folder(base, input.requestId);
  if (fs.existsSync(path.join(dir, 'receipt.json'))) {
    const r = getRecord(dir);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '修订 ID 已对应其他输入。');
    return status(dir, r, authority, ctx, config);
  }

  const record = {
    kind: 'detail',
    version: VERSION,
    ok: true,
    status: 'running',
    requestId: input.requestId,
    baseRequestId: input.baseRequestId,
    fingerprint,
    revision: {
      baseRequestId: input.baseRequestId,
      replacedPanelIds: input.replacements.map((r) => r.panelId),
      sources: plans.map((p) => ({ panelId: p.id, mode: p.mode, ...(p.source?.source || p.old.source) })),
    },
    product: original.product,
    createdAt: now(),
    updatedAt: now(),
    receiptPath: path.join(dir, 'receipt.json'),
    requestPath: path.join(dir, 'request.json'),
    panels: plans.map((p) => ({ id: p.id, status: 'pending', images: [] })),
  };
  json(record.receiptPath, record);
  active.add(dir);

  try {
    json(record.requestPath, input);
    for (const [i, p] of plans.entries()) {
      if (p.source) {
        authority.assertCurrent();
        record.panels[i] = { id: p.id, status: 'completed', source: p.source.source, images: [copyPanelImage(dir, p.id, p.source)] };
      }
    }
    json(record.receiptPath, record);

    const childApi = { runtime: api.runtime, config: api.config, pluginConfig: { ...config, outputRoot: dir } };
    for (const p of plans.filter((item) => item.request)) {
      authority.assertCurrent();
      signal?.throwIfAborted();
      const current = [...p.owned(), ...loadPanelReferences(loadReferences, p.request, p.id)];
      if (current.length !== p.refs.length || current.some((r, i) => r.sha256 !== p.refs[i].sha256)) {
        throw fail('REFERENCE_SOURCE_CHANGED', '修订参考素材发生变化；已有分屏保留。');
      }
      const panel = record.panels.find((x) => x.id === p.id);
      panel.status = 'running';
      json(record.receiptPath, record);
      onUpdate?.(response({ status: 'running', requestId: input.requestId, panelId: p.id, message: `正在修订 ${p.id}，其余分屏复用。` }));

      const run = createRunner(childApi, ctx, { deferPublication: true, ownedReferences: p.owned });
      const result = await run(`${input.requestId}-${p.id}`, p.request, signal);
      const saved =
        result.details.status === 'completed'
          ? getRecord(path.join(scope(ctx, childApi.pluginConfig, false), p.request.requestId))
          : result.details;
      Object.assign(panel, { status: saved.status, requestId: p.request.requestId, images: saved.images || [], code: saved.code });
      panel.productReferenceFiles = panelReferenceMode(p.panel) === 'required' ? p.references : [];
      record.updatedAt = now();
      json(record.receiptPath, record);

      if (saved.status !== 'completed') {
        throw fail('REVISION_INCOMPLETE', '修订分屏未确认完成；其余分屏已保留，不重试或继续生图。');
      }
      if (saved.specification?.status === 'mismatch') {
        panel.status = 'size_mismatch';
        throw fail('REPLACEMENT_SIZE_MISMATCH', '模型修订结果尺寸不符；保留原件，不重试或拼入长图。');
      }
      record.revision.sources.find((s) => s.panelId === p.id).resultSha256 = panel.images[0].sha256;
    }

    await assembleDetail(dir, record, authority, ctx, config);
    record.message = '指定分屏修订与完整长图重拼完成；原任务及未改分屏保持不变。';
    publishOutputs(dir, record, authority, ctx, config);
    return status(dir, record, authority, ctx, config);
  } catch (e) {
    record.ok = false;
    record.status = 'partial';
    record.updatedAt = now();
    record.code = /^[A-Z_]+$/.test(e.code || '') ? e.code : 'REVISION_INTERRUPTED';
    record.message = /^[A-Z_]+$/.test(e.code || '') ? e.message : '修订未完成；已保存图片保留，不自动重新提交。';
    json(record.receiptPath, record);
    return status(dir, record, authority, ctx, config);
  } finally {
    active.delete(dir);
  }
}

async function runDetail(api, ctx, input, signal, onUpdate, authority, loadReferences, cfg, config) {
  const base = scope(ctx, config, false);
  const prior = base && path.join(base, input.requestId);
  if (input.action === 'assemble') {
    if (!prior || !fs.existsSync(prior) || fs.lstatSync(prior).isSymbolicLink()) {
      throw fail('NOT_FOUND', '当前会话没有这个多屏任务。');
    }
    const r = getRecord(prior);
    if (r.kind !== 'detail') throw fail('INVALID_DETAIL', '不是多屏任务。');
    await assembleDetail(prior, r, authority, ctx, config);
    publishOutputs(prior, r, authority, ctx, config);
    return status(prior, r, authority, ctx, config);
  }

  const fingerprint = sha(JSON.stringify({ input, providerId: config.providerId || '' }));
  if (prior && fs.existsSync(prior)) {
    if (fs.lstatSync(prior).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '不允许符号链接。');
    const r = getRecord(prior);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '相同 requestId 对应不同的多屏输入，未提交。');
    publishOutputs(prior, r, authority, ctx, config);
    return status(prior, r, authority, ctx, config);
  }

  const requests = input.panels.map((panel) => panelRequest(input, panel));
  requireProductReferences(input.panels.map((panel, i) => ({ panel, references: requests[i].referenceFiles })));
  const provider = choose(providers(api, cfg, ctx), config);
  const snapshots = requests.map((req, i) => {
    const refs = loadPanelReferences(loadReferences, req, input.panels[i].id);
    preflight(provider, req, req.model ?? config.model ?? '', refs, input.panels[i].id);
    return refs;
  });

  authority.assertCurrent();
  ctx.assertInputCommitAllowed?.();
  signal?.throwIfAborted();
  const dir = folder(scope(ctx, config, true), input.requestId);
  if (fs.existsSync(path.join(dir, 'receipt.json'))) {
    const r = getRecord(dir);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '多屏 ID 已对应其他输入。');
    return status(dir, r, authority, ctx, config);
  }

  const record = {
    kind: 'detail',
    version: VERSION,
    ok: true,
    status: 'running',
    requestId: input.requestId,
    fingerprint,
    product: input.product,
    createdAt: now(),
    updatedAt: now(),
    receiptPath: path.join(dir, 'receipt.json'),
    requestPath: path.join(dir, 'request.json'),
    panels: input.panels.map((p) => ({ id: p.id, status: 'pending', images: [] })),
  };
  json(record.receiptPath, record);
  json(record.requestPath, input);
  active.add(dir);

  try {
    const childApi = { runtime: api.runtime, config: api.config, pluginConfig: { ...config, outputRoot: dir } };
    for (const [i, panel] of input.panels.entries()) {
      authority.assertCurrent();
      signal?.throwIfAborted();
      const req = requests[i];
      const refs = loadPanelReferences(loadReferences, req, panel.id);
      if (refs.length !== snapshots[i].length || refs.some((r, j) => r.sha256 !== snapshots[i][j]?.sha256)) {
        throw fail('REFERENCE_SOURCE_CHANGED', '本次素材在生成过程中发生变化；已有分屏保留。');
      }
      record.panels[i].status = 'running';
      json(record.receiptPath, record);
      onUpdate?.(
        response({
          status: 'running',
          requestId: input.requestId,
          screen: i + 1,
          total: input.panels.length,
          message: `正在生成第 ${i + 1}/${input.panels.length} 屏。`,
        }),
      );

      const childRun = createRunner(childApi, ctx, { deferPublication: true });
      const result = await childRun(`${input.requestId}-${panel.id}`, req, signal);
      const d = result.details;
      const saved = d.status === 'completed' ? getRecord(path.join(scope(ctx, childApi.pluginConfig, false), req.requestId)) : d;
      record.panels[i] = {
        ...record.panels[i],
        status: d.status,
        requestId: req.requestId,
        images: saved.images || [],
        code: d.code,
        receiptPath: saved.receiptPath,
        productReferenceFiles: panelReferenceMode(panel) === 'required' ? req.referenceFiles : [],
      };
      record.updatedAt = now();
      json(record.receiptPath, record);

      if (d.status !== 'completed') {
        record.ok = false;
        record.status = 'partial';
        record.message = '部分分屏未完成，成功图片已保留；未重试或继续付费生成。';
        json(record.receiptPath, record);
        return status(dir, record, authority, ctx, config);
      }
      if (saved.specification?.status === 'mismatch') {
        throw fail('PANEL_SIZE_MISMATCH', '实际分屏尺寸与请求不符；保留图片，未重新生图。');
      }
    }

    await assembleDetail(dir, record, authority, ctx, config);
    publishOutputs(dir, record, authority, ctx, config);
    return status(dir, record, authority, ctx, config);
  } catch (e) {
    record.ok = false;
    record.status = 'partial';
    record.updatedAt = now();
    record.code = /^[A-Z_]+$/.test(e.code || '') ? e.code : 'DETAIL_INTERRUPTED';
    record.message = /^[A-Z_]+$/.test(e.code || '') ? e.message : '执行未完成，已生成分屏保留；不会自动重新提交。';
    json(record.receiptPath, record);
    return status(dir, record, authority, ctx, config);
  } finally {
    active.delete(dir);
  }
}

async function prepareAnnotation(input, loadReferences) {
  validate(input);
  const refs = loadReferences({ referenceFiles: input.annotationLayout.images.map((im) => im.file) });
  const { renderAnnotation } = await import('./annotations.mjs');
  return { refs, rendered: await renderAnnotation(input.annotationLayout, input.size, refs) };
}

async function runAnnotation(ctx, input, authority, loadReferences, config, signal) {
  const refs = loadReferences({ referenceFiles: input.annotationLayout.images.map((im) => im.file) });
  const fingerprint = sha(JSON.stringify({ input, references: refs.map((r) => r.sha256) }));
  const base = scope(ctx, config, false);
  const prior = base && path.join(base, input.requestId);
  if (prior && fs.existsSync(prior)) {
    if (fs.lstatSync(prior).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '任务目录不能是符号链接。');
    const r = getRecord(prior);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '该 ID 已对应不同的商品图或标注布局。');
    return annotationStatus(r);
  }

  const prepared = await prepareAnnotation(input, loadReferences);
  const current = loadReferences({ referenceFiles: input.annotationLayout.images.map((im) => im.file) });
  if (
    current.length !== prepared.refs.length ||
    current.some((r, i) => r.sha256 !== prepared.refs[i].sha256) ||
    refs.some((r, i) => r.sha256 !== prepared.refs[i]?.sha256)
  ) {
    throw fail('REFERENCE_SOURCE_CHANGED', '标注商品图发生变化。');
  }

  authority.assertCurrent();
  signal?.throwIfAborted();
  ctx.assertInputCommitAllowed?.();
  const dir = folder(scope(ctx, config, true), input.requestId);
  const createdAt = now();
  if (fs.existsSync(path.join(dir, 'receipt.json'))) {
    const r = getRecord(dir);
    if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '标注 ID 已对应其他输入。');
    return annotationStatus(r);
  }

  const record = {
    ok: true,
    requestId: input.requestId,
    fingerprint,
    status: 'running',
    createdAt,
    updatedAt: createdAt,
    provider: null,
    renderMode: 'annotation',
    receiptPath: path.join(dir, 'receipt.json'),
    requestPath: path.join(dir, 'request.json'),
    references: [],
    images: [],
  };
  json(record.receiptPath, record);
  for (const [i, r] of refs.entries()) {
    const file = path.join(dir, `reference-${i + 1}.${r.info.extension}`);
    atomic(file, r.buffer);
    record.references.push({ source: r.relative, path: file, sha256: r.sha256, bytes: r.buffer.length, ...r.info });
  }
  json(record.requestPath, { ...input, providerInvoked: false, referenceSnapshots: record.references });
  const rendered = prepared.rendered;
  const file = path.join(dir, 'image-1.png');
  atomic(file, rendered.buffer);
  record.images = [
    { path: file, sha256: sha(rendered.buffer), bytes: rendered.buffer.length, width: rendered.width, height: rendered.height, mimeType: 'image/png' },
  ];
  record.annotation = rendered.annotation;
  json(path.join(dir, 'annotation.json'), record.annotation);
  record.status = 'completed';
  record.updatedAt = now();
  record.message = '商品图等比排版与坐标标注完成；未调用生图模型。';
  json(record.receiptPath, record);
  return annotationStatus(record);
}

export function createRunner(api, ctx, internal = {}) {
  const config = api?.pluginConfig || {};
  const assertInvocationCurrent =
    typeof ctx?.assertInvocationCurrent === 'function' ? () => ctx.assertInvocationCurrent() : () => {};

  const execute = async (_callId, input, signal, onUpdate) => {
    try {
      validate(input);
      assertInvocationCurrent();
      signal?.throwIfAborted();
      const cfg = ctx.getRuntimeConfig?.() || api.runtime?.config?.current?.() || ctx.runtimeConfig || ctx.config || api.config || {};

      if (input.action === 'inspect') {
        const list = providers(api, cfg, ctx);
        return response({
          ok: true,
          pluginId: PLUGIN_ID,
          version: VERSION,
          actions: ['detail', 'generate', 'annotate', 'status', 'assemble', 'deliver', 'collect', 'revise', 'view', 'inspect', 'preflight'],
          promptPolicy: 'verbatim',
          maxPromptCharacters: 16_000,
          maxReferenceImages: 5,
          automaticRetries: 0,
          multiPanel: {
            min: 2,
            max: 20,
            composition: 'lossless-vertical-png',
            defaultPanelSize: '1024x1536',
            generation: 'authorized-image-api',
            standaloneAnnotation: 'draft-only',
          },
          configuredProviderId: config.providerId || null,
          outputRoot: config.outputRoot || ctx.workspaceDir || null,
          referencePolicy: '默认使用当前 workspace 相对路径并强制防符号链接与防越界校验；outputRoot 控制产物输出根目录。',
          providers: list.map((p) => ({
            id: p.id,
            label: p.label,
            defaultModel: p.defaultModel,
            models: p.models,
            capabilities: p.capabilities,
          })),
          geometryNote: '部分 provider 的全局尺寸列表只覆盖文生图；带参考图时以 provider 编辑模式校验为准。不支持的参数会明确拒绝，不会自行改尺寸。',
          note: '仅本地能力检查，不证明云端余额、鉴权或真实生图已通过。',
        });
      }

      const authority = createWorkspaceAuthority(api, ctx, cfg, signal);
      const loadReferences = (request = input) => {
        const ws = fs.realpathSync(authority.root);
        const refs = (request.referenceFiles || []).map((relative) => {
          authority.assertCurrent();
          authority.authorize(relative);
          const file = safeReferencePath(ws, relative);
          if (authority.kind === 'workspace' && ctx.fsPolicy?.workspaceOnly && !within(fs.realpathSync(ctx.fsPolicy.root || ws), file)) {
            throw fail('REFERENCE_OUTSIDE_POLICY', '参考图超出宿主文件权限。');
          }
          const buffer = readBytes(file, 10 * 1024 * 1024);
          let info;
          try {
            info = imageInfo(buffer);
          } catch {
            throw fail('INVALID_REFERENCE_IMAGE', `参考图不是完整有效的 PNG/JPEG/WebP：${relative}`);
          }
          authority.verify(relative, buffer);
          return { relative, buffer, info, sha256: sha(buffer) };
        });
        const combined = [...(internal.ownedReferences?.() || []), ...refs];
        if (combined.length > 5) throw fail('TOO_MANY_REFERENCES', '最多 5 张参考图，包含工具内部引用的原分屏。');
        return combined;
      };

      if (input.action === 'collect') return await collectExisting(ctx, input, authority, config, signal);
      if (input.action === 'revise') return await reviseDetail(api, ctx, input, signal, onUpdate, authority, loadReferences, cfg, config);
      if (['detail', 'assemble'].includes(input.action)) {
        return await runDetail(api, ctx, input, signal, onUpdate, authority, loadReferences, cfg, config);
      }
      if (input.action === 'annotate') return await runAnnotation(ctx, input, authority, loadReferences, config, signal);
      if (input.action === 'preflight') {
        const refs = loadReferences();
        authority.assertCurrent();
        return response({
          ok: true,
          status: 'preflight_passed',
          pluginId: PLUGIN_ID,
          version: VERSION,
          referenceScope: authority.kind,
          ...(authority.workspaceId ? { workspaceId: authority.workspaceId } : {}),
          references: refs.map((r) => ({ relativePath: r.relative, sha256: r.sha256, bytes: r.buffer.length, ...r.info })),
          providerInvoked: false,
          requestCreated: false,
          message: '已验证当前授权下的真实参考图片字节；未调用生图模型、未创建生图任务。',
        });
      }

      const base = scope(ctx, config, false);
      const priorDir = base && path.join(base, input.requestId);
      const existing = priorDir && fs.existsSync(priorDir);
      if (['status', 'deliver', 'view'].includes(input.action)) {
        if (!existing) throw fail('NOT_FOUND', '当前 Agent/会话没有这个请求。');
        if (fs.lstatSync(priorDir).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '任务目录不能是符号链接。');
        const r = getRecord(priorDir);
        if (r.renderMode === 'annotation') return annotationStatus(r);
        if (input.action === 'view') return await viewOutput(priorDir, r, input, authority, ctx, config);
        if (input.action === 'deliver' && !internal.deferPublication) publishOutputs(priorDir, r, authority, ctx, config);
        return status(priorDir, r, authority, ctx, config);
      }

      const refs = loadReferences();
      const requested = {
        prompt: input.prompt,
        referenceFiles: refs.map((r) => ({ path: r.relative, sha256: r.sha256 })),
        model: input.model ?? config.model ?? '',
        size: input.size ?? '',
        aspectRatio: input.aspectRatio ?? '',
      };
      const fingerprint = sha(JSON.stringify({ ...requested, providerId: config.providerId || '' }));
      if (existing) {
        if (fs.lstatSync(priorDir).isSymbolicLink()) throw fail('UNSAFE_OUTPUT_PATH', '任务目录不能是符号链接。');
        const record = getRecord(priorDir);
        if (record.fingerprint !== fingerprint) {
          throw fail('REQUEST_ID_CONFLICT', '相同 requestId 对应不同提示词、图片或参数；未提交。');
        }
        if (!internal.deferPublication) publishOutputs(priorDir, record, authority, ctx, config);
        return status(priorDir, record, authority, ctx, config);
      }

      const provider = choose(providers(api, cfg, ctx), config);
      preflight(provider, input, requested.model, refs);
      if (ctx.agentDir !== undefined && !path.isAbsolute(ctx.agentDir)) {
        throw fail('MISSING_AGENT_OWNER', 'agentDir 必须是绝对路径。');
      }
      assertInvocationCurrent();
      authority.assertCurrent();
      signal?.throwIfAborted();
      ctx.assertInputCommitAllowed?.();

      const out = scope(ctx, config, true);
      const dir = folder(out, input.requestId);
      if (fs.existsSync(path.join(dir, 'receipt.json'))) {
        const r = getRecord(dir);
        if (r.fingerprint !== fingerprint) throw fail('REQUEST_ID_CONFLICT', '请求 ID 已被其他输入占用。');
        return status(dir, r, authority, ctx, config);
      }

      const createdAt = now();
      const record = {
        ok: true,
        requestId: input.requestId,
        fingerprint,
        status: 'running',
        createdAt,
        updatedAt: createdAt,
        provider: provider.id,
        requestedModel: requested.model || null,
        promptPath: path.join(dir, 'prompt.txt'),
        requestPath: path.join(dir, 'request.json'),
        receiptPath: path.join(dir, 'receipt.json'),
        references: [],
        images: [],
        message: '已登记单次提交；此 ID 不会自动重试。',
      };
      json(record.receiptPath, record);
      active.add(dir);

      try {
        atomic(record.promptPath, input.prompt);
        for (const [i, r] of refs.entries()) {
          const saved = path.join(dir, `reference-${i + 1}.${r.info.extension}`);
          atomic(saved, r.buffer);
          record.references.push({ source: r.relative, path: saved, sha256: r.sha256, bytes: r.buffer.length, ...r.info });
        }
        json(record.requestPath, { ...requested, providerId: provider.id, count: 1, promptTransport: 'verbatim', referenceSnapshots: record.references });
        json(record.receiptPath, record);
        assertInvocationCurrent();
        authority.assertCurrent();
        signal?.throwIfAborted();

        const result = await provider.generateImage({
          provider: provider.id,
          model: requested.model,
          prompt: input.prompt,
          cfg,
          agentDir: ctx.agentDir || ctx.workspaceDir,
          workspaceDir: ctx.workspaceDir,
          inputImages: refs.map((r) => ({ buffer: r.buffer, mimeType: r.info.mimeType, fileName: path.basename(r.relative) })),
          count: 1,
          size: input.size,
          aspectRatio: input.aspectRatio,
          timeoutMs: config.timeoutMs ?? 180_000,
          signal,
          assertInvocationCurrent: authority.assertCurrent,
        });

        authority.assertCurrent();
        signal?.throwIfAborted();
        if (!Array.isArray(result?.images) || result.images.length !== 1) {
          throw fail('INVALID_PROVIDER_IMAGE', 'provider 没有返回恰好一张图片。');
        }
        for (const [i, img] of result.images.entries()) {
          let info;
          try {
            info = imageInfo(img.buffer);
            if (img.mimeType && img.mimeType !== info.mimeType) throw new Error('MIME mismatch');
          } catch {
            throw fail('INVALID_PROVIDER_IMAGE', 'provider 返回的内容不是可核对的完整 PNG/JPEG/WebP。');
          }
          const file = path.join(dir, `image-${i + 1}.${info.extension}`);
          atomic(file, img.buffer);
          record.images.push({ path: file, sha256: sha(img.buffer), bytes: img.buffer.length, ...info });
          if (typeof img.revisedPrompt === 'string') {
            atomic(path.join(dir, `provider-revised-prompt-${i + 1}.txt`), img.revisedPrompt);
            record.providerRevisedPromptPresent = true;
          }
        }

        const first = record.images[0];
        const matchesSize = !input.size || input.size === `${first.width}x${first.height}`;
        const [aw, ah] = (input.aspectRatio || '1:1').split(':').map(Number);
        const matchesRatio = !input.aspectRatio || first.width * ah === first.height * aw;
        record.specification = {
          requested: { size: input.size ?? null, aspectRatio: input.aspectRatio ?? null },
          actual: { width: first.width, height: first.height },
          status: matchesSize && matchesRatio ? 'matched' : 'mismatch',
        };
        const cloudId = result.metadata?.requestId;
        if (typeof cloudId === 'string' && /^[A-Za-z0-9._:/-]{1,256}$/.test(cloudId)) {
          record.providerRequestId = cloudId;
        }
        record.status = 'completed';
        record.model = result.model || requested.model || null;
        record.updatedAt = now();
        record.message = '已收集真实返回的图片，并校验存档字节；视觉内容及文字质量仍需验收。';
        json(record.receiptPath, record);
        if (!internal.deferPublication) publishOutputs(dir, record, authority, ctx, config);
        return status(dir, record, authority, ctx, config);
      } catch (e) {
        record.status = 'unknown';
        record.updatedAt = now();
        record.code = e.code === 'INVALID_PROVIDER_IMAGE' ? e.code : 'PROVIDER_OUTCOME_UNKNOWN';
        record.message =
          e.code === 'INVALID_PROVIDER_IMAGE'
            ? e.message
            : '本次执行未能确认有效图片；可能已提交云端。请核对 provider 账单或任务，不会自动重试。';
        json(record.receiptPath, record);
        return progressStatus(dir, record);
      } finally {
        active.delete(dir);
      }
    } catch (e) {
      return response({
        ok: false,
        status: 'rejected',
        code: typeof e.code === 'string' && /^[A-Z_]+$/.test(e.code) ? e.code : 'LOCAL_ERROR',
        message: /^[A-Z_]+$/.test(e.code || '') ? e.message : '本地检查未通过，请核对调用上下文、路径和插件配置。',
      });
    }
  };

  return async (...args) => {
    const result = await execute(...args);
    const input = args[1];
    if (
      internal.deferPublication ||
      !['detail', 'generate', 'assemble', 'collect', 'revise', 'deliver'].includes(input?.action) ||
      result.details?.delivery?.publicationStatus !== 'published' ||
      typeof ctx.imagePublicationHost?.invoke !== 'function'
    ) {
      return result;
    }
    let record;
    try {
      const dir = path.join(scope(ctx, config, false), input.requestId);
      record = getRecord(dir);
      const cfg = ctx.getRuntimeConfig?.() || api.runtime?.config?.current?.() || ctx.runtimeConfig || ctx.config || api.config || {};
      const authority = createWorkspaceAuthority(api, ctx, cfg, args[2]);
      assertMediaOrigin(dir, record, authority, ctx, config);
      verifyRecordPaths(dir, record, authority, ctx, config);
      if (record.hostPublication?.status === 'published' && record.delivery?.acceptanceStatus === 'ready_for_proposal') {
        return status(dir, record, authority, ctx, config);
      }
      await completeHostPublication({
        ctx,
        input,
        record,
        assertCurrent: authority.assertCurrent,
        atomic,
        toolCallId: args[0],
        saveRecord: () => {
          record.updatedAt = now();
          json(record.receiptPath, record);
        },
      });
      return status(dir, record, authority, ctx, config);
    } catch (error) {
      return response({
        ...(record || result.details),
        delivery: {
          ...(record?.delivery || result.details?.delivery),
          acceptanceStatus: 'blocked',
          code: /^[A-Z_]+$/.test(error?.code || '') ? error.code : 'HOST_PUBLICATION_INTERRUPTED',
          message: '图片成果保留；媒体发布未确认，未重新生图。',
        },
      });
    }
  };
}
