const fail = (code, message) => Object.assign(new Error(message), { code });

const boxSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['x', 'y', 'width', 'height'],
  properties: {
    x: { type: 'number', minimum: 0 },
    y: { type: 'number', minimum: 0 },
    width: { type: 'number', exclusiveMinimum: 0 },
    height: { type: 'number', exclusiveMinimum: 0 },
  },
};

const anchorSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['x', 'y'],
  properties: {
    x: { type: 'number', minimum: 0, maximum: 1 },
    y: { type: 'number', minimum: 0, maximum: 1 },
  },
};

export const annotationSchema = {
  type: 'object',
  additionalProperties: false,
  required: ['images', 'labels'],
  description:
    '内部标注草稿的坐标。Tool 本地等比放置真实商品图并绘制文字和引线。box 为画布像素，componentBox 和 anchor 为商品图内 0–1 归一化坐标。部件名称与区域须依据已确认资料。',
  properties: {
    background: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    lineColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    textColor: { type: 'string', pattern: '^#[0-9a-fA-F]{6}$' },
    fontSize: { type: 'integer', minimum: 12, maximum: 120 },
    heading: {
      type: 'object',
      additionalProperties: false,
      required: ['text', 'box'],
      properties: {
        text: { type: 'string', minLength: 1, maxLength: 120 },
        box: boxSchema,
      },
    },
    images: {
      type: 'array',
      minItems: 1,
      maxItems: 4,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['id', 'file', 'box'],
        properties: {
          id: { type: 'string', pattern: '^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$' },
          file: {
            type: 'string',
            minLength: 1,
            maxLength: 1500,
            description: '工作区内已授权的干净商品实拍/抠图相对路径，不用生成的结构图推断真实部件。',
          },
          box: boxSchema,
        },
      },
    },
    labels: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['imageId', 'text', 'componentBox', 'box'],
        properties: {
          imageId: { type: 'string' },
          text: { type: 'string', minLength: 1, maxLength: 120 },
          componentBox: {
            ...boxSchema,
            description: '已确认部件在指定商品图片内的归一化边界。锚点默认区域中心。',
          },
          anchor: anchorSchema,
          box: {
            ...boxSchema,
            description: '画布像素文字框，须位于商品图框外，不能遮挡产品。',
          },
        },
      },
    },
  },
};

const isPlainObjectWithKeys = (x, keys) =>
  x && typeof x === 'object' && !Array.isArray(x) && Object.keys(x).every((k) => keys.includes(k));
const isFiniteNumber = (n) => typeof n === 'number' && Number.isFinite(n);
const isInside = (b, w, h) =>
  isPlainObjectWithKeys(b, ['x', 'y', 'width', 'height']) &&
  [b.x, b.y, b.width, b.height].every(isFiniteNumber) &&
  b.x >= 0 &&
  b.y >= 0 &&
  b.width > 0 &&
  b.height > 0 &&
  b.x + b.width <= w + 1e-9 &&
  b.y + b.height <= h + 1e-9;
const overlaps = (a, b) =>
  a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y;
const textOK = (t) =>
  typeof t === 'string' && t.trim().length > 0 && [...t].length <= 120 && !/[\u0000-\u001f\u007f-\u009f]/.test(t);

function wrapLines(text, box, fontSize) {
  const result = [];
  let line = '';
  let width = 0;
  for (const c of text) {
    const cw = fontSize * (c.codePointAt(0) < 256 ? 0.64 : 1);
    if (cw > box.width - 20) {
      throw fail('ANNOTATION_TEXT_OVERFLOW', '文字框太窄；未缩小或裁切文字。');
    }
    if (width + cw > box.width - 20) {
      result.push(line);
      line = '';
      width = 0;
    }
    line += c;
    width += cw;
  }
  result.push(line);
  if (result.length * fontSize * 1.35 + 16 > box.height) {
    throw fail('ANNOTATION_TEXT_OVERFLOW', '文字超出指定框；增大文字框或精简内容。');
  }
  return result;
}

export function validateAnnotation(layout, size) {
  if (typeof size !== 'string' || !/^\d+x\d+$/.test(size)) {
    throw fail('INVALID_ANNOTATION', '坐标标注需要明确 size。');
  }
  const [width, height] = size.split('x').map(Number);
  if (width < 1 || height < 1 || width > 8192 || height > 8192 || width * height > 16_000_000) {
    throw fail('INVALID_ANNOTATION', '标注画布须为 1–8192 像素且不超过 1600 万像素。');
  }
  if (
    !isPlainObjectWithKeys(layout, ['images', 'labels', 'heading', 'background', 'lineColor', 'textColor', 'fontSize']) ||
    !Array.isArray(layout.images) ||
    layout.images.length < 1 ||
    layout.images.length > 4 ||
    !Array.isArray(layout.labels) ||
    layout.labels.length < 1 ||
    layout.labels.length > 20
  ) {
    throw fail('INVALID_ANNOTATION', '标注需要 1–4 张商品图和 1–20 个已确认部件标签。');
  }
  for (const key of ['background', 'lineColor', 'textColor']) {
    if (layout[key] !== undefined && !/^#[0-9a-fA-F]{6}$/.test(layout[key])) {
      throw fail('INVALID_ANNOTATION', '标注颜色使用 #RRGGBB。');
    }
  }
  const fontSize = layout.fontSize ?? 24;
  if (!Number.isInteger(fontSize) || fontSize < 12 || fontSize > 120) {
    throw fail('INVALID_ANNOTATION', '标注字号范围 12–120。');
  }

  const ids = new Set();
  const occupied = [];
  for (const im of layout.images) {
    if (
      !isPlainObjectWithKeys(im, ['id', 'file', 'box']) ||
      !/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/.test(im.id || '') ||
      ids.has(im.id) ||
      typeof im.file !== 'string' ||
      !isInside(im.box, width, height) ||
      Object.values(im.box).some((v) => !Number.isInteger(v)) ||
      occupied.some((b) => overlaps(b, im.box))
    ) {
      throw fail('INVALID_ANNOTATION', '商品图 ID 须唯一，图片框须为画布内互不重叠的整数像素框。');
    }
    ids.add(im.id);
    occupied.push(im.box);
  }

  for (const label of layout.labels) {
    if (
      !isPlainObjectWithKeys(label, ['imageId', 'text', 'componentBox', 'anchor', 'box']) ||
      !ids.has(label.imageId) ||
      !textOK(label.text) ||
      !isInside(label.componentBox, 1, 1)
    ) {
      throw fail('INVALID_ANNOTATION', '标签须指向明确商品图和真实部件区域。');
    }
    const b = label.componentBox;
    const a = label.anchor ?? { x: b.x + b.width / 2, y: b.y + b.height / 2 };
    if (
      !isPlainObjectWithKeys(a, ['x', 'y']) ||
      ![a.x, a.y].every(isFiniteNumber) ||
      a.x <= b.x ||
      a.x >= b.x + b.width ||
      a.y <= b.y ||
      a.y >= b.y + b.height
    ) {
      throw fail('ANNOTATION_ANCHOR_OUTSIDE_COMPONENT', '引线锚点必须落在声明的部件区域内部。');
    }
    if (!isInside(label.box, width, height) || occupied.some((occ) => overlaps(occ, label.box))) {
      throw fail('ANNOTATION_LABEL_OVERLAP', '标签须在画布内，且不能覆盖商品图或其他标签。');
    }
    wrapLines(label.text, label.box, fontSize);
    occupied.push(label.box);
  }

  if (layout.heading) {
    const h = layout.heading;
    if (
      !isPlainObjectWithKeys(h, ['text', 'box']) ||
      !textOK(h.text) ||
      !isInside(h.box, width, height) ||
      occupied.some((occ) => overlaps(occ, h.box))
    ) {
      throw fail('INVALID_ANNOTATION', '标题框不可越界或遮挡商品/标签。');
    }
    wrapLines(h.text, h.box, fontSize * 1.25);
  }

  return { width, height, fontSize };
}

const escapeXml = (s) =>
  s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));

export async function renderAnnotation(layout, size, references) {
  const { width, height, fontSize } = validateAnnotation(layout, size);
  const { default: sharp } = await import('sharp');
  const layers = [];
  const transforms = [];

  for (const [i, image] of layout.images.entries()) {
    const ref = references[i];
    if (!ref) throw fail('INVALID_ANNOTATION', '缺少授权商品图。');
    const decoded = await sharp(ref.buffer, { limitInputPixels: 40_000_000 })
      .autoOrient()
      .ensureAlpha()
      .raw()
      .toBuffer({ resolveWithObject: true });
    const b = image.box;
    const scale = Math.min(b.width / decoded.info.width, b.height / decoded.info.height);
    const w = Math.max(1, Math.round(decoded.info.width * scale));
    const h = Math.max(1, Math.round(decoded.info.height * scale));
    const left = b.x + Math.floor((b.width - w) / 2);
    const top = b.y + Math.floor((b.height - h) / 2);
    const resized = await sharp(decoded.data, { raw: decoded.info }).resize(w, h, { fit: 'fill' }).png().toBuffer();
    layers.push({ input: resized, left, top });
    transforms.push({
      id: image.id,
      source: ref.relative,
      sha256: ref.sha256,
      left,
      top,
      width: w,
      height: h,
      sourceWidth: decoded.info.width,
      sourceHeight: decoded.info.height,
    });
  }

  const lineColor = layout.lineColor ?? '#315f79';
  const textColor = layout.textColor ?? '#202020';
  const background = layout.background ?? '#ffffff';
  const svg = [];
  const labels = [];

  const renderText = (content, b, f) =>
    `<text fill="${textColor}" font-family="PingFang SC,Noto Sans CJK SC,Microsoft YaHei,sans-serif" font-size="${f}">${wrapLines(content, b, f)
      .map((l, idx) => `<tspan x="${b.x + 10}" y="${b.y + 8 + f + idx * f * 1.35}">${escapeXml(l)}</tspan>`)
      .join('')}</text>`;

  for (const label of layout.labels) {
    const t = transforms.find((item) => item.id === label.imageId);
    const c = label.componentBox;
    const a = label.anchor ?? { x: c.x + c.width / 2, y: c.y + c.height / 2 };
    const endpoint = { x: t.left + a.x * t.width, y: t.top + a.y * t.height };
    const b = label.box;
    const cx = b.x + b.width / 2;
    const cy = b.y + b.height / 2;
    const dx = endpoint.x - cx;
    const dy = endpoint.y - cy;
    const ratio = Math.min(
      dx === 0 ? Infinity : b.width / 2 / Math.abs(dx),
      dy === 0 ? Infinity : b.height / 2 / Math.abs(dy),
    );
    const start = { x: cx + dx * ratio, y: cy + dy * ratio };
    svg.push(
      `<line x1="${start.x}" y1="${start.y}" x2="${endpoint.x}" y2="${endpoint.y}" stroke="${lineColor}" stroke-width="2"/>` +
        `<circle cx="${endpoint.x}" cy="${endpoint.y}" r="4" fill="${lineColor}"/>` +
        `<rect x="${b.x}" y="${b.y}" width="${b.width}" height="${b.height}" rx="5" fill="${background}" stroke="${lineColor}"/>` +
        renderText(label.text, b, fontSize),
    );
    labels.push({ text: label.text, imageId: label.imageId, componentBox: c, anchor: a, endpoint, box: b });
  }

  if (layout.heading) {
    svg.push(renderText(layout.heading.text, layout.heading.box, fontSize * 1.25));
  }

  layers.push({
    input: Buffer.from(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">${svg.join('')}</svg>`),
    top: 0,
    left: 0,
  });

  const buffer = await sharp({
    create: { width, height, channels: 4, background },
  })
    .composite(layers)
    .png()
    .toBuffer();

  return {
    buffer,
    width,
    height,
    mimeType: 'image/png',
    extension: 'png',
    annotation: {
      coordinateSystem: 'normalized-oriented-source-image',
      transforms,
      labels,
      semanticVerification: 'caller-supplied-confirmed-component-regions',
    },
  };
}
