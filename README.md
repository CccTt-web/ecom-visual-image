# ecom-visual-image 🎨

[English](./README.en.md) | 简体中文

> **装在 AI Agent（OpenClaw）里的电商商详生图执行引擎：给它商品实拍图和卖点，逐屏生成、无损拼成完整商详长图；哪一屏不满意就只改那一屏，绝不整套重跑，也不怕模型把商品画歪。**

---

## 一、30 秒看懂：这是什么，怎么用（通俗版）

**一句话**：这是装在你 AI Agent 里的**电商视觉落地执行器**。

平时直接用 AI 聊天做电商详情页，最头疼的不是「画不出图」，而是 **商品越画越不像实物、改一行字整套重抽、多张图得自己手动拼、一报错就重复扣生图费**。

装上 `ecom-visual-image` 后，你只需要把商品实拍图扔给 Agent、用人话提需求，它会按内置的确定性工作流，自动接上你已经授权的生图模型，把整套 2–20 屏商详稳稳做出来。

### 它会带你走的路（6 步）

```text
查参考图 → 逐屏生图 → 无损拼长图 → 单屏外科返工 → 实拍坐标标注 → 核验交付
```

| 步骤 | 通俗解释 | 插件 + Agent 实际干什么 |
|---|---|---|
| 1️⃣ 查图防画歪 | 先看每屏有没有真实商品图 | 调用生图模型前逐屏核对实拍参考图，缺图立即暂停提醒补图，绝不让模型凭空瞎猜外观 |
| 2️⃣ 逐屏生图 | 按你的卖点一屏一屏出图 | 原样把每屏完整提示词（单屏最高 16,000 字）和对应视角实拍图发给你授权的生图模型 |
| 3️⃣ 无损拼长图 | 多屏自动拼成完整商详长图 | 确认 2–20 屏宽度完全一致后，在本地无损纵向拼成一张完整 PNG 长图，不裁切、不拉伸 |
| 4️⃣ 单屏返工 | 哪一屏不好，就只重做那一屏 | 只需点名修改第 2 屏，自动带上原屏和商品参考图局部重做；其余分屏**原字节保留**，自动重拼新长图 |
| 5️⃣ 跨单混拼 & 标注 | 自由拼图 / 给实拍图画部件引线 | 可把不同次生成的好图直接混拼成新长图；也支持不调模型，直接在真实实拍图上画引线和文字标注草稿 |
| 6️⃣ 核验交付 | 每张图可核对、不丢旧版本 | 自动校验图片完整性和像素级拼接一致性，输出长图、全部分屏与交付清单；每次修订独立存档，旧版随时回看 |

### 怎么用（就 3 步）

**第 1 步：装进你的 OpenClaw（也可以直接把下面这段话发给你的 Agent，让它自己装）**

```text
帮我克隆 https://github.com/CccTt-web/ecom-visual-image.git，进入目录确认 Node.js >= 22，运行 npm install 和 npm test。测试通过后，按 README 把 ecom-visual-image 接入我的 OpenClaw 配置并保留已有插件。
```

**第 2 步：对你的 AI Agent 直接说人话**

- 「这是这款无线耳机的正面和侧面实拍图，帮我规划并生成一套 4 屏商详长图，最后第 4 屏做纯参数表。」
- 「第 2 屏的耳垫特写换成旋钮特写，只重做第 2 屏，第 1、3、4 屏别动，重拼一张新长图。」
- 「把刚才单图生成的封面图，和第一版商详里的 P02、P03 混拼成最终版长图。」
- 「别调生图模型，直接用这张耳机实拍图画一张头梁、耳垫、按键的结构标注草稿。」

**第 3 步：直接拿结果**

产物自动落在工作区 `outputs/` 目录下：完整无损长图（`long-image.png`）、每一屏独立原图（`P01-1.png`…）以及完整交付清单（`delivery.json`）。超过 8 MiB 的超长图会自动附带一张轻量预览图，方便客户端秒开。

### 一句话记住用法

> **给商品实拍图 → 对 AI 说人话 → 逐屏生成并无损拼成长图 → 哪屏不满意只改哪屏**

---

## 二、为什么不能直接聊天生图，必须用这个插件？

| 痛点维度 | 普通 AI 对话生图 | 装上 `ecom-visual-image` 后 |
|---|---|---|
| 商品外观一致性 | 经常凭空脑补，越画越不像实物 | **参考图强门禁**：展示商品的分屏没传实拍图直接拦停，纯文案屏可标 `no-product` |
| 局部修改成本 | 改一个标题错字，整张图/整套屏全部重抽 | **外科式单屏返工（`revise`）**：只改指定屏，其余分屏原字节复用，不花冤枉钱 |
| 多屏拼长图 | 生成完还得进 PS 手动对齐拼接 | **本地无损纵向拼接**：2–20 屏自动拼成完整长图，宽度不齐直接拒绝，绝不拉伸变形 |
| 提示词还原度 | 容易被中间层偷偷改写或截断 | **完整提示词原样透传**：单屏最高 16,000 字符原样直达生图模型 |
| 报错重复扣费 | 超时/中断后 Agent 习惯性重试，重复扣费 | **幂等防重 + 零隐式重试**：先原子落盘回执再调模型，同 ID 重放绝不二次计费 |
| 商品结构标注 | 让模型直接画结构图经常乱指部件、文字乱码 | **实拍坐标标注（`annotate`）**：不调生图模型，原图等比放置 + SVG 引线，自动防遮挡防重叠 |

---

## 三、已实测能力清单（`npm test` 8/8 通过）

| 能力模块 | 实测验证项 |
|---|---|
| OpenClaw 插件注册 | ✅ 正确注册 Tool `ecom_visual_image_run` 与发布服务 `ecom-visual-image-publication` |
| 图像容器校验 | ✅ 零依赖校验 PNG / JPEG / WebP 头部、校验和与像素行，拦截截断/损坏图片 |
| 无损纵向拼接 | ✅ 等宽多屏无损拼合为完整 PNG；宽度不一致精准拦截 `PANEL_WIDTH_MISMATCH` |
| 商品参考图门禁 | ✅ 缺图在调用付费 API 前直接拦停 `PRODUCT_REFERENCE_REQUIRED`，零无效生图调用 |
| 幂等与冲突保护 | ✅ 同 `requestId` + 同输入重放不重复调用模型；不同输入拦截 `REQUEST_ID_CONFLICT` |
| 外科式单屏返工 | ✅ `revise` 提示词重做（自动带上原屏+原参考图）与 `sourceRequestId` 复用均逐字节保留未改屏 |
| 跨请求自由混拼 | ✅ `collect` 支持零模型调用混拼单图与多屏任务中的指定 `panelId` |
| 实拍坐标标注 & 路径安全 | ✅ 真实 PNG 合成 + 拦截标签重叠/文字溢出；拦截路径穿越、隐藏文件与符号链接 |

---

## 四、设计红线（写进插件代码的硬约束）

1. **没给商品实拍图，绝不替你瞎画**：默认所有展示商品的分屏都必须带真实参考图；只有纯文字屏（`no-product`）或用户明确接受外观偏差（`confirmed-text-only`）才允许不带图。
2. **绝不悄悄自动重试扣费**：每次生图前先原子落盘 `receipt.json`，超时或中断保留已完成分屏，绝不在后台偷偷重新提交付费生图请求。
3. **尺寸不对绝不偷偷裁切或拉伸**：拼接与单屏替换严格校验宽高，不匹配直接保留原图并明确报错。
4. **严格工作区边界**：只允许读取授权工作区内的相对路径图片，拒绝 URL、绝对路径、跨目录穿越与符号链接。

---

## 五、目录结构

```text
ecom-visual-image/
├── index.mjs                    # OpenClaw 插件入口 + Node.js ESM 统一导出
├── openclaw.plugin.json         # OpenClaw 插件与 Tool/Service 契约声明
├── src/
│   ├── runner.mjs               # 核心工作流引擎（11 项操作、参考图门禁、幂等防重与恢复）
│   ├── workspace-authority.mjs  # 工作区路径防越界 / 防符号链接校验
│   ├── compose.mjs              # sharp 无损纵向拼接 & 审阅缩略图生成
│   ├── annotations.mjs          # 实拍商品图坐标标注与 SVG 引线合成
│   ├── media.mjs                # 零依赖 PNG / JPEG / WebP 容器完整性校验
│   ├── publication-service.mjs  # 交付核验服务（像素级拼接检查 + >8MiB 自动预览）
│   ├── host-publication.mjs     # 宿主媒体回执校验适配
│   └── public-result.mjs        # 8 KiB 有界公开返回投影
├── examples/                    # 9 份可直接参考的 JSON 调用示例
└── test/                        # 内置自动化测试套件（npm test）
```

---

## 六、开发者接入速查

### 环境要求

- **Node.js >= 22**
- 唯一运行时依赖：`sharp`（跨平台支持 macOS / Linux / Windows）

### 方式 A：作为 OpenClaw 插件接入

```bash
git clone https://github.com/CccTt-web/ecom-visual-image.git
cd ecom-visual-image
npm install
npm test
```

在 `openclaw.json` 中合并以下配置（保留你已启用的其他插件）：

```json
{
  "plugins": {
    "load": {
      "paths": ["/path/to/ecom-visual-image"]
    },
    "allow": ["ecom-visual-image"],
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

### 方式 B：作为 Node.js ESM 工具库直接调用

```js
import { readFile, writeFile } from 'node:fs/promises';
import { composePanels } from './index.mjs';

const panels = await Promise.all(
  ['P01.png', 'P02.png'].map((p) => readFile(p)),
);
const { buffer } = await composePanels(panels);
await writeFile('long-image.png', buffer);
```

> 完整的 `createRunner`、`createPublicationService` 与 11 项 Action（`detail` / `revise` / `collect` / `generate` / `annotate` / `view` / `status` / `deliver` / `assemble` / `preflight` / `inspect`）参数示例见 [`examples/`](./examples/) 目录与 [`openclaw.plugin.json`](./openclaw.plugin.json)。

---

## License

[MIT](./LICENSE) © 2026 Wysander
