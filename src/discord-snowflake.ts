const DISCORD_EPOCH_MS = 1420070400000;
const MAX_SNOWFLAKE = (1n << 64n) - 1n;

export function discordSnowflakeTimestamp(id: string): number | null {
  if (typeof id !== 'string' || !/^[1-9]\d{0,19}$/.test(id)) return null;
  const snowflake = BigInt(id);
  const offset = snowflake >> 22n;
  if (snowflake > MAX_SNOWFLAKE || offset === 0n) return null;
  return DISCORD_EPOCH_MS + Number(offset);
}
