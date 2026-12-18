# ecom-visual-image 🎨

English | [简体中文](./README.md)

> **An e-commerce product detail page (PDP) execution engine for AI Agents (OpenClaw) & Node.js: give your agent real product photos and selling points, generate screen by screen, stitch losslessly into one long PDP image, and revise a single screen without re-rolling the rest.**

---

## 1. Understand in 30 Seconds: What It Does & How to Use It

**In one sentence**: It is a **deterministic e-commerce visual production engine** plugged into your AI Agent.

When making multi-screen e-commerce product detail pages with ordinary AI chat, the real pain isn't generating a single pretty image — it's **product hallucination, re-rolling the entire page to fix one typo, manually stitching 8 panels in Photoshop, and accidental double-billing on retries**.

With `ecom-visual-image`, you hand your Agent real product photos and speak in plain language. The plugin drives your authorized image model screen by screen, blocks missing product references before spending a cent, stitches panels losslessly on your machine, and lets you swap a single panel while keeping every other panel byte-for-byte intact.

### The 6-Step Workflow

```text
Check Refs → Generate Panels → Lossless Stitch → Surgical Revise → Photo Callouts → Verified Delivery
```

| Step | Plain English | What the Plugin + Agent Actually Do |
|---|---|---|
| 1. Check Refs | Make sure every product shot has a real photo | Checks every screen before any paid API call; pauses with `PRODUCT_REFERENCE_REQUIRED` if a product screen is missing references |
| 2. Generate | Render 2–20 panels with full prompts | Sends verbatim prompts (up to 16,000 chars/panel) + authorized product photos to your configured image provider |
| 3. Stitch | Turn separate panels into one long PDP | Verifies identical widths and losslessly stitches panels vertically via `sharp` — never crops or stretches |
| 4. Revise | Fix panel 2 without touching panels 1, 3, 4 | Re-renders only the target panel (passing the original panel + product photo) or swaps in an already-fixed image, preserving untouched panels byte-for-byte |
| 5. Collect & Annotate | Mix panels or label real product parts | Combine panels across prior requests with zero model calls, or draw non-overlapping SVG callouts directly onto real product photos |
| 6. Deliver | Clean outputs with full version history | Verifies container integrity & pixel-exact stitching, outputs `long-image.png`, every panel, and `delivery.json`, keeping old revisions intact |

### How to Use It (3 Steps)

**Step 1 — Install (or paste this prompt to your AI Agent to install it for you):**

```text
Clone https://github.com/CccTt-web/ecom-visual-image.git, verify Node.js >= 22, run npm install and npm test, then follow the README to register ecom-visual-image in my OpenClaw config without removing existing plugins.
```

**Step 2 — Talk to your Agent naturally:**

- *"Use these front and side headphone photos to build a 4-panel product detail page, with panel 4 as a clean text-only spec table."*
- *"Replace only panel 2 with a close-up of the volume dial, keep panels 1, 3, and 4 untouched, and restitch the long image."*
- *"Don't call any image model — draw callout labels for the headband, cushion, and controls directly on the real product photo."*

**Step 3 — Pick up your files** in `outputs/`: the full lossless `long-image.png`, every individual panel, an automatic `<= 8 MiB` preview PNG if the stitched image is huge, and `delivery.json`.

---

## 2. Why Use This Plugin Instead of Plain Chat Image Generation?

| Challenge | Plain AI Chat | With `ecom-visual-image` |
|---|---|---|
| Product fidelity | Models hallucinate shapes when refs are omitted | **Product Reference Gate** blocks missing refs before paid calls (`no-product` for pure text screens) |
| Fixing one typo | Re-roll the entire set and lose good screens | **Surgical `revise`** redoes only target panel(s); untouched panels stay byte-for-byte identical |
| Long-scroll stitching | Manual alignment in Photoshop | **Lossless local vertical stitching** (2–20 panels); rejects width mismatches instead of stretching |
| Prompt distortion | Middleware silently rewrites or truncates prompts | **Verbatim prompt transport** up to 16,000 chars per screen |
| Retry double-billing | Crashes/timeouts trigger blind retries | **Idempotent receipts & zero silent retries** (`REQUEST_ID_CONFLICT` on mismatched replay) |
| Spec callouts | AI-drawn diagrams point to imaginary parts | **Real-photo `annotate`** draws validated SVG callouts with overlap & overflow protection |

---

## 3. Built-in Guardrails

1. **No product photo, no guessing** — product-bearing screens fail fast before any paid API call unless explicitly marked `no-product` or `confirmed-text-only`.
2. **Zero silent retries** — `receipt.json` is written atomically before dispatch; interrupted batches preserve completed panels without silently re-billing.
3. **Never silently crop or stretch** — mismatched panel dimensions fail explicitly and keep original files untouched.
4. **Strict workspace confinement** — relative workspace paths only; blocks URLs, path traversal, hidden paths, and symlinks.

---

## 4. Quick Setup for Developers

**Requirements**: Node.js >= 22 · Single dependency: `sharp`

```bash
git clone https://github.com/CccTt-web/ecom-visual-image.git
cd ecom-visual-image
npm install
npm test
```

Register in `openclaw.json` (`plugins.load.paths`, `plugins.allow`, `plugins.entries`):

```json
{
  "plugins": {
    "load": { "paths": ["/path/to/ecom-visual-image"] },
    "allow": ["ecom-visual-image"],
    "entries": {
      "ecom-visual-image": {
        "enabled": true,
        "config": { "timeoutMs": 180000 }
      }
    }
  }
}
```

Or use directly in Node.js ESM (`composePanels`, `renderAnnotation`, `createRunner`, `createPublicationService`). Ready-to-use JSON payloads for all 11 actions live in [`examples/`](./examples/).

---

## License

[MIT](./LICENSE) © 2026 Wysander
