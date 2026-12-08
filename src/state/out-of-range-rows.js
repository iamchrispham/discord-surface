'use strict';

const OUT_OF_RANGE_ROWS = Object.freeze({
  RECEIPT: Object.freeze({ read: 'receipt', key: 'id' }),
  BINDING: Object.freeze({ read: 'binding', key: 'channel_id' }),
  TOPIC_PUBLICATION: Object.freeze({ read: 'topic publication', key: 'request_id' }),
  ENDED_FAILURE_NOTICE: Object.freeze({ read: 'ended failure notice', key: 'messageId' })
});

const outOfRange = value => typeof value === 'bigint' && !Number.isSafeInteger(Number(value));

// With a list, a statement refused for an integer past 2^53 is read again with big integers: in-range rows become numbers, the rest are listed once.
function rowsListingOutOfRange(db, sql, params, unreadable, { read, key }) {
  try {
    return db.prepare(sql).all(...params);
  } catch (error) {
    if (!unreadable || error?.code !== 'ERR_OUT_OF_RANGE') throw error;
  }
  return db.prepare(sql, { readBigInts: true }).all(...params).filter(row => {
    const column = Object.keys(row).find(name => outOfRange(row[name]));
    if (!column) {
      for (const name of Object.keys(row)) if (typeof row[name] === 'bigint') row[name] = Number(row[name]);
      return true;
    }
    const id = typeof row[key] === 'bigint' ? String(row[key]) : row[key];
    if (!unreadable.some(entry => entry.read === read && entry.id === id)) {
      unreadable.push({ read, id, error: `${column} holds ${row[column]}, outside the safe integer range` });
    }
    return false;
  });
}

module.exports = { OUT_OF_RANGE_ROWS, rowsListingOutOfRange };
