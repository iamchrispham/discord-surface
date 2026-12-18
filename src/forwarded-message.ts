// A Discord forward carries the forwarded message in a snapshot, not in its own content. The material is data the
// operator passed on, never the operator's own instruction, so it never enters the message's content.

import { type Attachment, discordAttachmentInputs, normalizeAttachments } from './attachments';

export interface ForwardedMessage {
  messageId: string | null;
  channelId: string | null;
  guildId: string | null;
  content: string;
  attachments: Attachment[];
  omittedSnapshots: number;
}

// The limit a message's own content has at intake.
const FORWARDED_CONTENT_MAX_LENGTH = 10000;
// discord-api-types MessageReferenceType.Forward
const FORWARD_REFERENCE_TYPE = 1;
const SNOWFLAKE = /^[0-9]{1,20}$/;

type Fields = Record<string, unknown>;

const isRecord = (value: unknown): value is Fields => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

function valuesOf(value: unknown): unknown[] {
  if (Array.isArray(value)) return value;
  if (isRecord(value) && typeof value.values === 'function') {
    try { return [...(value as { values(): Iterable<unknown> }).values()]; } catch { return []; }
  }
  return [];
}

export function isForwardedMessage(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const reference = message.reference;
  return (isRecord(reference) && reference.type === FORWARD_REFERENCE_TYPE) || valuesOf(message.messageSnapshots).length > 0;
}

function material(messageId: unknown, channelId: unknown, guildId: unknown, content: unknown, attachments: unknown,
  snapshots: number): Fields {
  const id = (value: unknown) => typeof value === 'string' ? value : null;
  return {
    messageId: id(messageId),
    channelId: id(channelId),
    guildId: id(guildId),
    content: typeof content === 'string' ? content : '',
    attachments,
    omittedSnapshots: Math.max(0, snapshots - 1)
  };
}

// A list of several snapshots passes on the first and counts the rest.
export function forwardedFromDiscordMessage(message: unknown): Fields | undefined {
  if (!isForwardedMessage(message)) return undefined;
  const { reference, messageSnapshots } = message as Fields;
  const source = isRecord(reference) ? reference : {};
  const snapshots = valuesOf(messageSnapshots);
  const first = isRecord(snapshots[0]) ? snapshots[0] : {};
  return material(source.messageId, source.channelId, source.guildId, first.content,
    discordAttachmentInputs(first.attachments), snapshots.length);
}

function rawAttachmentInputs(value: unknown): unknown {
  if (!Array.isArray(value)) return value ?? [];
  return value.map(attachment => isRecord(attachment)
    ? { url: attachment.url, filename: attachment.filename, contentType: attachment.content_type ?? null, size: attachment.size }
    : attachment);
}

// Discord's own payload, which the library collapses to the last of several snapshots and can merge with a cached
// source message.
export function forwardedFromRawMessage(data: unknown): Fields | undefined {
  if (!isRecord(data)) return undefined;
  const reference = isRecord(data.message_reference) ? data.message_reference : {};
  const snapshots = Array.isArray(data.message_snapshots) ? data.message_snapshots : [];
  if (reference.type !== FORWARD_REFERENCE_TYPE && snapshots.length === 0) return undefined;
  const first = isRecord(snapshots[0]) && isRecord(snapshots[0].message) ? snapshots[0].message : {};
  return material(reference.message_id, reference.channel_id, reference.guild_id, first.content,
    rawAttachmentInputs(first.attachments), snapshots.length);
}

const ARRIVAL_COPY: unique symbol = Symbol('forwarded material at arrival');
type Carrier = Fields & { [ARRIVAL_COPY]?: Fields };

// The library shares a snapshot with its cache of the source message, and an edit of the source rewrites it, so the
// material is copied once when the message arrives. The copy rides on the object, spreads included, and the first wins.
export function captureForwarded(message: unknown, fromRaw?: Fields): Fields | undefined {
  if (!isRecord(message)) return undefined;
  const carrier = message as Carrier;
  if (Object.prototype.hasOwnProperty.call(carrier, ARRIVAL_COPY)) return carrier[ARRIVAL_COPY];
  const copy = fromRaw ?? forwardedFromDiscordMessage(message);
  if (copy) {
    try { carrier[ARRIVAL_COPY] = copy; } catch {}
  }
  return copy;
}

export function hasForwardedCopy(message: unknown): boolean {
  return isRecord(message) && Object.prototype.hasOwnProperty.call(message, ARRIVAL_COPY);
}

export function uncopiedForwards(page: unknown): unknown[] {
  return valuesOf(page).filter(message => isForwardedMessage(message) && !hasForwardedCopy(message));
}

function sourceId(value: unknown, name: string): string | null {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string' || !SNOWFLAKE.test(value)) throw new TypeError(`forwarded ${name} is invalid`);
  return value;
}

// Absent is null. A present value that breaks a message limit throws, so intake refuses the event.
export function normalizeForwardedMessage(value: unknown): ForwardedMessage | null {
  if (value === undefined || value === null) return null;
  if (!isRecord(value)) throw new TypeError('forwarded message must be an object');
  if (typeof value.content !== 'string' || value.content.length > FORWARDED_CONTENT_MAX_LENGTH) {
    throw new TypeError('forwarded content is invalid');
  }
  const omitted = value.omittedSnapshots ?? 0;
  if (!Number.isSafeInteger(omitted) || (omitted as number) < 0) throw new TypeError('forwarded snapshot count is invalid');
  return {
    messageId: sourceId(value.messageId, 'messageId'),
    channelId: sourceId(value.channelId, 'channelId'),
    guildId: sourceId(value.guildId, 'guildId'),
    content: value.content,
    attachments: normalizeAttachments(value.attachments),
    omittedSnapshots: omitted as number
  };
}

export function hasForwardedMaterial(value: ForwardedMessage | null | undefined): boolean {
  return Boolean(value && (value.content.length > 0 || value.attachments.length > 0));
}

export function serializeForwardedMessage(value: ForwardedMessage | null | undefined): string | null {
  return hasForwardedMaterial(value) ? JSON.stringify(value) : null;
}

// A value that no longer validates reads as no forward, never as an error.
export function forwardedMaterial(value: unknown): ForwardedMessage | null {
  try {
    const forwarded = normalizeForwardedMessage(value);
    return hasForwardedMaterial(forwarded) ? forwarded : null;
  } catch {
    return null;
  }
}

export function deserializeForwardedMessage(value: unknown): ForwardedMessage | null {
  if (typeof value !== 'string') return null;
  try { return forwardedMaterial(JSON.parse(value)); } catch { return null; }
}
