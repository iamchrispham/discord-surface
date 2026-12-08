// Startup recovery keys each answer by the answered row's message id, so a row without one gets no answer.
export function withMessageId<Row extends { discord_id?: unknown }>(rows: Row[]): Array<Row & { discord_id: string }> {
  return rows.filter((row): row is Row & { discord_id: string } => typeof row.discord_id === 'string');
}
