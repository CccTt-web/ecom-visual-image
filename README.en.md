# ecom-visual-image

English | [简体中文](./README.md)

An **OpenClaw plugin & standalone Node.js ESM toolkit** for e-commerce product detail page (PDP) multi-screen AI image generation, deterministic lossless vertical stitching, surgical single-panel revision, coordinate callout annotation, and SHA-256 verifiable delivery.

---

## Key Features

- **Product Reference Gate**: Before invoking any paid image-generation API, `detail` and `revise` verify that every product-bearing screen includes authorized product reference images. Missing references fail fast with `PRODUCT_REFERENCE_REQUIRED`; text-only screens can explicitly declare `productReferenceMode: "no-product"`, while `"confirmed-text-only"` requires explicit caller confirmation.
- **Verbatim Prompt Transport**: Sends full prompts untouched (up to 16,000 UTF-16 chars per screen, 256 Ki chars total) without silent rewriting or truncation.
- **Deterministic Lossless Vertical Stitching**: Losslessly stitches 2–20 screens vertically via `sharp` (default `1024x1536`, up to 100M total pixels). Rejects mismatched widths rather than silently cropping or stretching.
- **Surgical Single-Panel Revision (`revise`)**: Fix 1..N screens in an existing long-scroll PDP without regenerating untouched screens:
  - **Reuse mode**: Swap panels with already-fixed images (`sourceRequestId` / `sourcePanelId`) with zero model calls.
  - **Regenerate mode**: Re-render only the specified panels (automatically passing the original panel + product references) and deterministically re-stitch the full long image while keeping the prior task immutable.
- **Cross-Request Assembly (`collect`)**: Combine single images or individual `panelId`s from multiple completed requests in the same session into a new stitched long image with zero model calls.
- **Coordinate Callout Annotation (`annotate`)**: Place real product photos proportionally on a canvas and render SVG leader lines, anchors, and non-overlapping callout boxes with strict bounds/overflow checks.
- **Idempotency & Zero Silent Retries**: Atomically writes `receipt.json` before dispatching to any provider. Replaying the same `requestId` + identical inputs never double-bills; conflicting inputs return `REQUEST_ID_CONFLICT`.
- **Verifiable Delivery & 8 KiB Bounded Output**: Writes lossless outputs plus `delivery.json` with SHA-256 hashes, pixel-level stitch verification via the publication service, optional `<= 8 MiB` `-preview.png` for oversized long images, and strictly `<= 8 KiB` public tool result metadata.

---

## Quick Start

### Requirements

- **Node.js >= 22**
- Single runtime dependency: `sharp`

### Install

```bash
git clone https://github.com/CccTt-web/ecom-visual-image.git
cd ecom-visual-image
npm install
npm test
```

### OpenClaw Plugin Registration

Add the directory to `plugins.load.paths`, allow `ecom-visual-image`, and enable it under `plugins.entries`:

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

Registered contracts:
- Tool: `ecom_visual_image_run` (`openclaw:ecom-visual-image:ecom_visual_image_run`)
- Service: `ecom-visual-image-publication`

### Actions Overview

`detail` · `revise` · `collect` · `generate` · `annotate` · `view` · `status` · `deliver` · `assemble` · `preflight` · `inspect`

See [`examples/`](./examples/) for ready-to-use JSON payloads and [`README.md`](./README.md) for the complete Chinese specification.

---

## License

[MIT](./LICENSE) © 2026 Wysander
