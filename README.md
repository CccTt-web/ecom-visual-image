# ecom-visual-image

[English](./README.en.md) | 简体中文

面向电商视觉与商品详情页（商详）生产的 **OpenClaw 插件 & Node.js ESM 工具库**。支持 **2–20 屏商详长图生成**、**商品参考图强门禁防幻觉**、**无损纵向拼接**、**单屏外科式返工重拼（`revise`）**、**跨请求自由混拼（`collect`）**、**真实商品图坐标引线标注（`annotate`）**，以及 **幂等防重复计费与 SHA-256 可核验交付清单**。

---

## 核心特性

- **商品参考图门禁（Product Reference Gate）**：`detail` / `revise` 在发起任何付费生图调用前，先检查所有展示商品的分屏是否实际传入了授权商品参考图。缺图即返回 `PRODUCT_REFERENCE_REQUIRED`；纯文案/参数屏可显式声明 `productReferenceMode: "no-product"`，仅在人工明确接受外观偏差风险后才允许 `confirmed-text-only`。
- **完整提示词原样透传（Verbatim Prompt）**：不截断、不自动改写或压缩提示词（单屏最高 16,000 UTF-16 字符，总输入最高 256 Ki 字符），保持视觉 Agent 对构图与文案的完整控制。
- **确定性无损纵向拼接（Lossless Stitching）**：基于 `sharp` 纯像素级纵向拼接 2–20 屏（默认单屏 `1024x1536`，总像素上限 1 亿），宽度不一致直接拒绝，绝不悄悄裁切或拉伸变形。
- **外科式单屏返工（Surgical `revise`）**：已有 6/8/10 屏长图只需修改其中 1–2 屏时，未改分屏 **原字节复用**，支持：
  - **复用修正版**：用 `sourceRequestId`（及可选 `sourcePanelId`）直接替换并零模型调用重拼；
  - **单屏局部重生**：用 `prompt` 仅重新生成目标屏（自动携带原分屏与原商品参考图），完成后自动重拼整条长图，原任务版本完整保留。
- **跨请求自由混拼（`collect`）**：将同一会话内不同请求的单图或多屏任务中的指定 `panelId` 按任意顺序零成本重排拼成长图。
- **坐标引线结构标注（`annotate`）**：无需生图模型，直接等比放置真实商品图并用 SVG 绘制不遮挡、不溢出的引线与部件文字框，产出本地标注草稿。
- **幂等防重与零隐式重试**：发起模型调用前先原子落盘 `receipt.json`；相同 `requestId` + 相同输入重放不会重复生图；相同 `requestId` 不同输入返回 `REQUEST_ID_CONFLICT`；异常中断保留已完成分屏，绝不悄悄重试扣费。
- **可核验交付与 8 KiB 有界返回**：输出完整长图、全部分屏与 `delivery.json`（含 SHA-256、字节数、宽高与可选媒体发布回执），公开 Tool 返回严格控制在 8 KiB 内；超过 8 MiB 的长图发布服务自动附带轻量 `-preview.png`，超过 10 MiB 时 `view` 自动返回审阅缩略图而不改动原图。

---

## 架构一览

```text
ecom-visual-image/
├── index.mjs                    # OpenClaw 插件入口 + Node.js ESM 统一导出
├── openclaw.plugin.json         # OpenClaw 插件与 Tool/Service 契约声明
├── src/
│   ├── runner.mjs               # 核心状态机（11 个 action、参考图门禁、幂等与恢复）
│   ├── workspace-authority.mjs  # 工作区相对路径防越界/防符号链接校验与可扩展 Authority
│   ├── compose.mjs              # sharp 无损纵向拼接 & 审阅缩略图生成
│   ├── annotations.mjs          # 坐标标注布局校验与 SVG 引线合成引擎
│   ├── media.mjs                # 零依赖 PNG / JPEG / WebP 容器与像素行完整性校验
│   ├── publication-service.mjs  # 媒体发布服务（像素级拼接核验 + <=8MiB 预览 + 不可变回执）
│   ├── host-publication.mjs     # 宿主发布回执校验适配器
│   └── public-result.mjs        # 8 KiB 有界公开返回投影
├── examples/                    # 各 action 调用示例 JSON
└── test/                        # Node 内置测试套件（node --test）
```

---

## 快速开始

### 环境要求

- **Node.js >= 22**
- 依赖仅 1 个核心图像库：`sharp`（跨平台支持 macOS / Linux / Windows）

### 1. 作为 OpenClaw 插件安装

```bash
git clone https://github.com/CccTt-web/ecom-visual-image.git
cd ecom-visual-image
npm install
```

在 OpenClaw 配置的 `plugins.load.paths` 中加入该插件目录，并在 `plugins.entries` 与 `plugins.allow` 中启用：

```json
{
  "plugins": {
    "load": {
      "paths": [
        "/path/to/ecom-visual-image"
      ]
    },
    "allow": [
      "ecom-visual-image"
    ],
    "entries": {
      "ecom-visual-image": {
        "enabled": true,
        "config": {
          "timeoutMs": 180000
        }
      }
    }
  }
}
```

插件将自动注册：
- **Tool**：`ecom_visual_image_run`（完整权限名：`openclaw:ecom-visual-image:ecom_visual_image_run`）
- **Service**：`ecom-visual-image-publication`

可选插件配置字段（`openclaw.plugin.json`）：

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `providerId` | `string` | 宿主公开生图 provider ID；仅配置了单个 provider 时可省略 |
| `model` | `string` | 默认生图模型 ID，可被单次调用参数覆盖 |
| `outputRoot` | `string` | 可选绝对路径，指定任务存档与交付输出根目录（默认当前 `workspaceDir`） |
| `timeoutMs` | `integer` | 传给生图 provider 的超时毫秒数（1000–600000，默认 `180000`） |

### 2. 作为 Node.js ESM 库直接调用

```js
import {
  createRunner,
  createPublicationService,
  composePanels,
  renderAnnotation,
  imageInfo,
} from './index.mjs';

const api = {
  runtime: {
    imageGeneration: {
      listProviders: () => [myImageProvider],
    },
  },
  pluginConfig: { timeoutMs: 180000 },
};

const publication = createPublicationService(api);
publication.start();

const ctx = {
  agentId: 'design-agent',
  sessionKey: 'agent:design-agent:session:demo',
  sessionId: 'session-001',
  workspaceDir: '/abs/path/to/workspace',
  assertInvocationCurrent: () => {},
  imagePublicationHost: undefined,
};
ctx.imagePublicationHost = publication.bind(ctx);

const run = createRunner(api, ctx);

// 生成 3 屏商详长图并自动无损拼接
const result = await run('call-001', {
  action: 'detail',
  requestId: 'sku-001-detail-v1',
  referenceFiles: ['inputs/product-front.png'],
  product: { name: 'Ceramic Pour-Over Kettle 600ml' },
  panels: [
    { id: 'P01', prompt: 'Screen 1 hero shot...' },
    { id: 'P02', prompt: 'Screen 2 close-up...', referenceFiles: ['inputs/product-side.png'] },
    { id: 'P03', productReferenceMode: 'no-product', prompt: 'Screen 3 spec table...' },
  ],
});

console.log(result.details.delivery.manifest);
```

---

## Action 一览

| Action | 用途 | 是否调用生图 API | 示例 |
| --- | --- | --- | --- |
| `detail` | 生成 2–20 屏商详并自动无损纵向拼成长图 | 是 | [examples/detail.json](./examples/detail.json) |
| `revise` | 修改已有商详中的指定 1–20 屏（支持复用已有修正版或局部重生）并重拼 | 按需 | [examples/revise-prompt.json](./examples/revise-prompt.json) / [examples/revise-reuse.json](./examples/revise-reuse.json) |
| `collect` | 按顺序混拼同会话不同请求的单图或指定分屏 | 否 | [examples/collect.json](./examples/collect.json) |
| `generate` | 单图生成，与 `detail` 共用幂等存档与交付清单 | 是 | [examples/generate.json](./examples/generate.json) |
| `annotate` | 在真实商品实拍图上绘制坐标引线与部件标签草稿 | 否 | [examples/annotation.json](./examples/annotation.json) |
| `view` | 读取单图、完整长图或指定 `panelId` 图像内容块（>10MiB 自动审阅缩略图） | 否 | `{"action":"view","requestId":"...","panelId":"P01"}` |
| `status` | 查询任务进度、产物校验状态与交付清单 | 否 | [examples/status.json](./examples/status.json) |
| `deliver` | 沿用原 `requestId` 恢复成果发布与回执校验 | 否 | `{"action":"deliver","requestId":"..."}` |
| `assemble` | 对已生成齐全的分屏重新执行无损拼接与发布 | 否 | `{"action":"assemble","requestId":"..."}` |
| `preflight` | 校验 1–5 张参考图路径权限与图像容器完整性 | 否 | [examples/preflight.json](./examples/preflight.json) |
| `inspect` | 查看可用生图 provider、模型列表与插件能力边界 | 否 | [examples/inspect.json](./examples/inspect.json) |

---

## 产物目录结构

每次任务完成后，插件会在输出根目录下生成两类可追溯记录：

```text
<outputRoot>/
├── ecom-visual-runs/<sessionBucket32>/<requestId>/
│   ├── receipt.json          # 完整任务回执（指纹、分屏来源、SHA-256、尺寸规格）
│   ├── request.json          # 原始请求快照与参考图 SHA-256
│   ├── long-image.png        # 无损纵向拼接完整长图（detail/collect/revise）
│   └── ecom-visual-runs/...  # 各分屏独立生图回执与原图
└── outputs/<agentId>/<sessionHash16>/<requestHash16>/
    ├── long-image.png        # 正式交付完整长图
    ├── long-image-preview.png# 当原长图 > 8 MiB 时由发布服务自动附带的轻量预览
    ├── P01-1.png             # 各分屏原图
    ├── P02-1.png
    └── delivery.json         # 完整 SHA-256 交付清单与媒体回执索引
```

---

## 运行测试

```bash
npm test
```

内置测试套件覆盖：
- PNG / JPEG / WebP 容器完整性与损坏数据拦截
- 无损纵向拼接与宽度不一致拦截
- 坐标标注防重叠、防文字溢出、锚点越界校验与真实 PNG 合成
- `detail` 多屏生成、商品参考图门禁（`PRODUCT_REFERENCE_REQUIRED` / `no-product` / `confirmed-text-only`）、幂等重放与 `REQUEST_ID_CONFLICT`
- `revise` 单屏提示词重做（自动注入原分屏与原参考图）与 `sourceRequestId` 零成本复用替换
- `collect` 跨请求单图 + 多屏指定 `panelId` 自由混拼
- `view` 图像读取与 8 KiB 有界公开返回投影
- `ecom-visual-image-publication` 服务像素级拼接校验与不可变 SHA-256 回执签发
- 路径穿越与符号链接安全拦截

---

## License

[MIT](./LICENSE) © 2026 Wysander
