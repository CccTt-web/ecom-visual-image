import { createRunner, PLUGIN_ID, VERSION } from './src/runner.mjs';
import { createPublicationService, PUBLICATION_SERVICE_ID, TOOL_NAME } from './src/publication-service.mjs';
import { annotationSchema, renderAnnotation, validateAnnotation } from './src/annotations.mjs';
import { composePanels, reviewPreview } from './src/compose.mjs';
import { imageInfo } from './src/media.mjs';
import { createWorkspaceAuthority, resolveOutputRoot, safeReferencePath } from './src/workspace-authority.mjs';
import { boundedPublicDetails, PUBLIC_DETAILS_LIMIT, publicResultText } from './src/public-result.mjs';

const productReferenceMode = {
  type: 'string',
  enum: ['required', 'no-product', 'confirmed-text-only'],
  description:
    '默认 required，展示商品须实际传入适用的授权商品图。明确不展示商品的屏用 no-product。确实缺图时先请用户补图或确认纯文生图及外观偏差风险，收到明确选择后仅对获准分屏填写 confirmed-text-only。',
};

export {
  PLUGIN_ID,
  VERSION,
  TOOL_NAME,
  PUBLICATION_SERVICE_ID,
  PUBLIC_DETAILS_LIMIT,
  annotationSchema,
  createRunner,
  createPublicationService,
  createWorkspaceAuthority,
  resolveOutputRoot,
  safeReferencePath,
  composePanels,
  reviewPreview,
  renderAnnotation,
  validateAnnotation,
  imageInfo,
  boundedPublicDetails,
  publicResultText,
};

export const parameters = {
  type: 'object',
  additionalProperties: false,
  required: ['action'],
  properties: {
    action: {
      type: 'string',
      enum: ['detail', 'generate', 'annotate', 'status', 'assemble', 'deliver', 'collect', 'revise', 'view', 'inspect', 'preflight'],
      description:
        '详情长图用 detail；改指定屏用 revise，复用原屏并自动重拼整条长图。单独交付图片用 generate。annotate 仅在插件内部绘制标注草稿，返回文本状态。collect 混拼已有生图 API 产物。inspect/preflight 仅按需诊断。',
    },
    annotationLayout: annotationSchema,
    sourceRequestIds: {
      type: 'array',
      minItems: 2,
      maxItems: 20,
      items: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
      description: 'collect 专用：同一当前会话已完成单图 requestId，按从上到下顺序；只复用拼接，不生图。',
    },
    sources: {
      type: 'array',
      minItems: 2,
      maxItems: 20,
      description:
        'collect 专用，与 sourceRequestIds 二选一。按最终从上到下顺序混拼已有图片；每项 id 是新集合中的唯一分屏名，requestId 是来源任务，多屏来源必须指定 panelId。不同请求可混用，无需重新生图。',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'requestId'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          requestId: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          panelId: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
        },
      },
    },
    baseRequestId: {
      type: 'string',
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',
      description: 'revise 专用：当前 Agent/会话内已完成的 detail/collect/revise 原任务。原任务保持不变，新 requestId 保存完整修订版。',
    },
    replacements: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      description:
        'revise 专用：每项指定要替换的原 panelId。提供 sourceRequestId（多屏来源再加 sourcePanelId）复用修正版，不生图；或提供完整 prompt 只生成该屏，展示商品时使用适用的授权商品图，省略时继承原屏的商品参考图；可用原屏辅助改图。未指定屏保留，原顺序和尺寸不变，自动重拼完整长图。',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['panelId'],
        properties: {
          panelId: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          sourceRequestId: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          sourcePanelId: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          prompt: { type: 'string', minLength: 1, maxLength: 16000 },
          productReferenceMode,
          referenceFiles: { type: 'array', maxItems: 4, items: { type: 'string', minLength: 1 } },
          model: { type: 'string', minLength: 1, maxLength: 200 },
        },
      },
    },
    panelId: {
      type: 'string',
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',
      description: 'view 专用：查看指定分屏；省略查看长图或单图。',
    },
    product: {
      type: 'object',
      description: 'detail 必填：本次真实商品资料、卖点和来源等。随任务归档，不另调用规划模型；必要事实与设计要求须由调用方写进每屏完整 prompt。',
      additionalProperties: true,
    },
    panels: {
      type: 'array',
      minItems: 2,
      maxItems: 20,
      description:
        'detail 必填：按最终从上到下顺序的分屏。每屏必填完整 prompt，原样发给授权生图 API。展示商品时继承顶层商品参考图或逐屏覆盖；缺所需视角时用空 referenceFiles 表示缺口，Tool 会在生图前返回。按数组顺序自动拼成长图。',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'prompt'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          prompt: { type: 'string', minLength: 1, maxLength: 16000 },
          productReferenceMode,
          referenceFiles: { type: 'array', maxItems: 5, items: { type: 'string', minLength: 1 } },
          size: { type: 'string', pattern: '^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$' },
          aspectRatio: { type: 'string', pattern: '^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$' },
        },
      },
    },
    requestId: {
      type: 'string',
      pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$',
      description: '生产、恢复和查看操作必填。恢复和看图沿用原 ID；collect/revise 使用新的集合或修订 ID。同一 ID 重放不重新生图。',
    },
    prompt: {
      type: 'string',
      minLength: 1,
      maxLength: 16000,
      description: 'generate 必填。完整最终提示词，原样传给生图 provider；不自动规划、改写或压缩。',
    },
    referenceFiles: {
      type: 'array',
      maxItems: 5,
      items: { type: 'string', minLength: 1 },
      description:
        '当前工作区已授权输入的相对图片路径，按引用顺序排列；detail 顶层为展示商品的分屏共用参考图，允许逐屏覆盖；不接受 URL、资产 URI、绝对路径或跨目录路径。preflight 必填 1–5 张。',
    },
    model: { type: 'string', minLength: 1, maxLength: 200, description: '可选，provider 内模型 ID。省略时交给该 provider 的默认选择。' },
    size: { type: 'string', pattern: '^[1-9][0-9]{0,4}x[1-9][0-9]{0,4}$' },
    aspectRatio: { type: 'string', pattern: '^[1-9][0-9]{0,3}:[1-9][0-9]{0,3}$' },
  },
};

export default {
  id: PLUGIN_ID,
  name: '电商视觉生图执行器',
  register(api) {
    const publication = createPublicationService(api);
    api.registerService(publication);
    api.registerTool(
      {
        contextVersion: 2,
        create: (ctx) => {
          const executionContext = Object.create(ctx);
          Object.defineProperty(executionContext, 'imagePublicationHost', {
            get: () => ctx.imagePublicationHost || (publication.isActive() ? publication.bind(ctx) : undefined),
          });
          return {
            name: TOOL_NAME,
            catalogMode: 'direct-only',
            label: '电商视觉生图执行器',
            description:
              '电商商详长图生成（detail）、指定分屏外科式返工重拼（revise）、多请求自由混拼（collect）、单图生成（generate）与商品坐标标注（annotate）。展示商品的分屏默认强制校验商品参考图，避免模型凭空臆造外观；支持幂等 requestId 防重复计费、无损纵向拼接与 SHA-256 交付清单校验。',
            parameters,
            execute: createRunner(api, executionContext),
          };
        },
      },
      { names: [TOOL_NAME] },
    );
  },
};
