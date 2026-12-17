// Bounded public tool result projection (<= 8 KiB UTF-8).
// Durable receipt.json and delivery.json retain the full metadata and hashes.
export const PUBLIC_DETAILS_LIMIT = 8192;

const fits = (value) => Buffer.byteLength(JSON.stringify(value), 'utf8') <= PUBLIC_DETAILS_LIMIT;
const pick = (value, keys) =>
  Object.fromEntries(keys.filter((key) => value?.[key] !== undefined).map((key) => [key, value[key]]));
const primaryFields = ['relativePath', 'sha256', 'byteLength', 'mimeType'];

export function publicResultText(details) {
  const d = details.delivery;
  if (!d) return JSON.stringify(details);
  return JSON.stringify({
    ok: details.ok,
    status: details.status,
    requestId: details.requestId,
    screens: details.panelCount ?? details.panels?.length ?? 1,
    delivery: {
      ...pick(d, [
        'publicationStatus',
        'acceptanceStatus',
        'code',
        'primary',
        'manifest',
        'fileCount',
        'filesComplete',
        'manifestOnly',
        'attachmentsComplete',
      ]),
    },
    media: {
      ...pick(details.media, ['attachmentCount', 'attachmentsComplete', 'manifestOnly']),
      inlineAttachmentCount: details.media?.attachments?.length ?? 0,
    },
    message: d.message,
  });
}

export function boundedPublicDetails(record) {
  if (!record.receiptPath && !record.delivery) {
    if (fits(record)) return record;
    return {
      ...pick(record, ['ok', 'status', 'requestId', 'code']),
      summaryOnly: true,
      omittedFields: Object.keys(record).filter((key) => !['ok', 'status', 'requestId', 'code'].includes(key)),
      message: '本次诊断信息超过宿主持久化预算，未内联完整诊断；未创建生产任务。',
    };
  }

  const result = pick(record, [
    'ok',
    'kind',
    'version',
    'status',
    'requestId',
    'code',
    'message',
    'createdAt',
    'updatedAt',
    'provider',
    'requestedModel',
    'model',
    'providerRequestId',
    'specification',
    'receiptPath',
    'promptPath',
    'requestPath',
    'workspaceId',
    'baseRequestId',
  ]);

  if (record.images) result.images = record.images;
  if (record.longImage) result.longImage = record.longImage;
  if (record.panels) {
    result.panelCount = record.panels.length;
    result.panels = record.panels.map((panel) => pick(panel, ['id', 'status', 'requestId', 'code']));
    result.panelsComplete = true;
  }
  if (record.references) result.referenceCount = record.references.length;

  const delivery = record.delivery;
  const attachments = record.media?.attachments || [];
  const files = delivery?.files || [];
  const attachmentCount = delivery?.publicationStatus === 'published' ? files.length : 0;

  if (delivery) {
    result.delivery = {
      ...pick(delivery, [
        'schemaVersion',
        'generationStatus',
        'publicationStatus',
        'acceptanceStatus',
        'code',
        'message',
        'primary',
        'manifest',
      ]),
      files,
      fileCount: files.length,
      filesComplete: true,
      manifestOnly: false,
      attachmentsComplete: attachments.length === attachmentCount,
    };
    if (delivery.primary && delivery.publicationStatus === 'published') {
      Object.assign(result, pick(delivery.primary, primaryFields));
    }
  }

  result.media = {
    attachments,
    attachmentCount,
    attachmentsComplete: attachments.length === attachmentCount,
    manifestOnly: false,
  };
  if (fits(result)) return result;

  if (result.delivery) {
    result.delivery = { ...result.delivery, files: [], filesComplete: false, manifestOnly: true };
    result.media = { ...result.media, manifestOnly: true };
  }
  if (fits(result)) return result;

  for (const key of ['images', 'longImage', 'promptPath', 'requestPath']) delete result[key];
  result.inlineRecordDetails = false;
  if (fits(result)) return result;

  result.media = {
    ...result.media,
    attachments: attachments.slice(0, 1),
    attachmentsComplete: attachments.length <= 1 && attachments.length === attachmentCount,
    manifestOnly: true,
  };
  if (result.delivery) result.delivery.attachmentsComplete = result.media.attachmentsComplete;
  if (fits(result)) return result;

  if (result.panels) {
    delete result.panels;
    result.panelsComplete = false;
  }
  if (result.delivery?.primary) {
    result.delivery.primary = pick(result.delivery.primary, primaryFields);
  }
  for (const key of [
    'createdAt',
    'updatedAt',
    'provider',
    'requestedModel',
    'model',
    'providerRequestId',
    'specification',
    'workspaceId',
  ]) {
    delete result[key];
  }
  if (fits(result)) return result;

  result.media = { ...result.media, attachments: [], attachmentsComplete: attachmentCount === 0 };
  if (result.delivery) result.delivery.attachmentsComplete = result.media.attachmentsComplete;
  if (fits(result)) return result;

  delete result.receiptPath;
  result.receiptPathOmitted = true;
  if (fits(result)) return result;

  delete result.message;
  if (result.delivery) delete result.delivery.message;
  if (fits(result)) return result;

  throw new Error('Public result identity exceeds the host details budget.');
}
