export interface Attachment {
  url: string;
  filename: string;
  contentType: string | null;
  size: number;
}

// Anything but a collection or an array passes through, so normalizeAttachments refuses it.
export function discordAttachmentInputs(value: unknown): unknown {
  let attachments = value;
  if (attachments === undefined || attachments === null) attachments = [];
  else if (!Array.isArray(attachments) && typeof (attachments as { values?: unknown }).values === 'function') {
    try { attachments = [...(attachments as { values(): Iterable<unknown> }).values()]; } catch {}
  }
  if (!Array.isArray(attachments)) return attachments;
  return attachments.map(attachment => {
    if (!attachment || typeof attachment !== 'object') return attachment;
    const record = attachment as Record<string, unknown>;
    return { url: record.url, filename: record.filename ?? record.name, contentType: record.contentType ?? null, size: record.size };
  });
}

export function normalizeAttachments(value: unknown): Attachment[] {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value)) throw new TypeError('attachments must be an array');
  if (value.length > 25) throw new TypeError('attachments must contain at most 25 items');
  return value.map((input: unknown, index): Attachment => {
    if (!input || typeof input !== 'object' || Array.isArray(input)) throw new TypeError(`attachment ${index} must be an object`);
    const attachment = input as Record<string, unknown>;
    const url = attachment.url;
    if (typeof url !== 'string' || url.length === 0 || url.length > 2048 || /[\u0000-\u001f\u007f]/.test(url)) throw new TypeError(`attachment ${index} url is invalid`);
    let parsed: URL;
    try { parsed = new URL(url); } catch { throw new TypeError(`attachment ${index} url is invalid`); }
    if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) throw new TypeError(`attachment ${index} url must be an http or https URL`);
    const filename = attachment.filename;
    if (typeof filename !== 'string' || filename.length === 0 || filename.length > 255 || /[\u0000-\u001f\u007f]/.test(filename)) throw new TypeError(`attachment ${index} filename is invalid`);
    const contentType = attachment.contentType === undefined || attachment.contentType === null ? null : attachment.contentType;
    if (contentType !== null && (typeof contentType !== 'string' || contentType.length === 0 || contentType.length > 255 || /[\u0000-\u001f\u007f]/.test(contentType))) throw new TypeError(`attachment ${index} contentType is invalid`);
    // isSafeInteger does not narrow unknown; retain the original property reads.
    if (!Number.isSafeInteger(attachment.size) || (attachment.size as number) < 0) throw new TypeError(`attachment ${index} size is invalid`);
    return { url, filename, contentType, size: attachment.size as number };
  });
}
