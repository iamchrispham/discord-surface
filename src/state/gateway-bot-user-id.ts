import type { DirectPostDatabase, SqlRow, SqlStatement } from './direct-post/contracts';

interface GatewayBotUserIdDatabase extends DirectPostDatabase {
  exec(sql: string): void;
  prepare(sql: string): SqlStatement & {
    get(): SqlRow | undefined;
    run(key: string, value: string): void;
  };
}

const KEY = 'gateway.bot-user-id';

function isBotUserId(value: unknown): value is string {
  return typeof value === 'string' && /^[1-9][0-9]{0,19}(?![\s\S])/.test(value) &&
    BigInt(value) <= 18446744073709551615n;
}

export function readGatewayBotUserId(db: DirectPostDatabase): string | undefined {
  const value = db.prepare('SELECT value FROM meta WHERE key=?').all(KEY)[0]?.value;
  return isBotUserId(value) ? value : undefined;
}

export function saveGatewayBotUserId(db: GatewayBotUserIdDatabase, userId: unknown): void {
  if (!isBotUserId(userId)) return;
  const timeout = Number(db.prepare('PRAGMA busy_timeout').get()?.timeout);
  db.exec('PRAGMA busy_timeout = 0');
  try {
    if (readGatewayBotUserId(db) === userId) return;
    db.prepare(`INSERT INTO meta(key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE meta.value IS NOT excluded.value`).run(KEY, userId);
  } finally {
    db.exec(`PRAGMA busy_timeout = ${timeout}`);
  }
}
