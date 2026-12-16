import { discordSnowflakeTimestamp } from '../discord-snowflake';

const MINUTE_MS = 60_000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

function elapsedText(ageMs: number): string {
  if (ageMs < 0) return 'age unavailable because the timestamp is ahead of the Gateway clock';
  if (ageMs < MINUTE_MS) return 'less than 1 minute ago';
  let unitMs = MINUTE_MS;
  let unit = 'minute';
  if (ageMs >= DAY_MS) {
    unitMs = DAY_MS;
    unit = 'day';
  } else if (ageMs >= HOUR_MS) {
    unitMs = HOUR_MS;
    unit = 'hour';
  }
  const count = Math.floor(ageMs / unitMs);
  return `${count} ${unit}${count === 1 ? '' : 's'} ago`;
}

export function offerAgeLine(id: string, repeatOffer = false, now: () => number = Date.now): string | null {
  const sentAt = discordSnowflakeTimestamp(id);
  if (sentAt === null) return null;
  const ageMs = now() - sentAt;
  if (!Number.isFinite(ageMs) || (!repeatOffer && ageMs <= 10 * MINUTE_MS)) return null;
  const offer = repeatOffer ? 'repeat offer' : 'first offer';
  return `Discord request sent at ${new Date(sentAt).toISOString()} (${elapsedText(ageMs)}, ${offer}). The request may be out of date, so check that it still applies before acting and ask the sender if that is unclear.`;
}
