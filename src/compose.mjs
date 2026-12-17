import sharp from 'sharp';

/**
 * Deterministic, lossless vertical concatenation for multi-screen detail pages.
 * Rejects mismatched widths instead of silently cropping or stretching.
 */
export async function composePanels(buffers) {
  if (!Array.isArray(buffers) || buffers.length < 2) {
    throw Object.assign(new Error('至少需要 2 张分屏图片进行拼接。'), { code: 'INVALID_PANELS' });
  }
  const sizes = await Promise.all(
    buffers.map((b) => sharp(b, { limitInputPixels: 100_000_000 }).metadata()),
  );
  const width = sizes[0]?.width;
  const height = sizes.reduce((h, m) => h + (m.height || 0), 0);

  if (!width || sizes.some((m) => m.width !== width)) {
    throw Object.assign(new Error('分屏实际宽度不同；保留原屏，不裁切、拉伸或重新生图。'), {
      code: 'PANEL_WIDTH_MISMATCH',
    });
  }
  if (width * height > 100_000_000) {
    throw Object.assign(new Error('合成超过一亿像素；分屏已保留。'), {
      code: 'COMPOSITION_TOO_LARGE',
    });
  }

  let top = 0;
  const layers = buffers.map((input, i) => {
    const layer = { input, top, left: 0 };
    top += sizes[i].height;
    return layer;
  });

  const buffer = await sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 255, g: 255, b: 255, alpha: 0 },
    },
  })
    .composite(layers)
    .png()
    .toBuffer();

  return { buffer, width, height, mimeType: 'image/png', extension: 'png' };
}

/**
 * Bounded review derivative for viewer preview only; never replaces the lossless original.
 */
export async function reviewPreview(buffer) {
  return sharp(buffer, { limitInputPixels: 100_000_000 })
    .resize({ width: 2048, height: 4096, fit: 'inside', withoutEnlargement: true })
    .flatten({ background: '#ffffff' })
    .jpeg({ quality: 80 })
    .toBuffer();
}
