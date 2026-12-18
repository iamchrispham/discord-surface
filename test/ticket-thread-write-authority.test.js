'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const discord = require('discord.js');
const { threadArchive, threadOpen } = require('../src/cli');
const { SurfaceState, READINESS } = require('../src/state');
const { recordTicketThreadOpened } = require('../src/state/ticket-threads');

const START = 1_800_000_000_000;
const CHANNEL = '130000000000000001';
const THREAD = '130000000000000002';
const GUILD = '130000000000000003';
const NATIVE = '9caa5d21-2169-429d-918b-5f08651b5dbd';
const NEXT_NATIVE = 'f8296579-092b-4503-bf98-1f3c2b6d4913';
const TICKET = 'D831';
const WRITE = { create: 'POST', archive: 'PATCH', reopen: 'PATCH' };
const flush = async () => { for (let i = 0; i < 5; i++) await new Promise(resolve => setImmediate(resolve)); };

// One ticket thread command through a real client built by the command, whose transport is stubbed. The first `limited`
// writes are answered 429, with `header` as their Retry-After when given.
async function ticketWrite(t, op, { limited = 0, header = '', rebindAtMs = null } = {}) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: START });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-write-831-'));
  const state = new SurfaceState(path.join(dir, 'surface.sqlite'));
  t.after(() => { state.close(); fs.rmSync(dir, { recursive: true, force: true }); });
  state.setConfig({ guildId: GUILD, operatorId: 'operator', secretFile: path.join(dir, 'unused.secret') });
  const spec = { channelId: CHANNEL, guildId: GUILD, provider: 'codex', nativeId: NATIVE, workspace: dir, conductorId: 'ticket', repoKey: 'repo' };
  state.bind(spec, { intakeCutoff: '0' });
  state.setBindingReadiness(CHANNEL, READINESS.READY, 'fixture', state.getBinding(CHANNEL));
  if (op !== 'create') recordTicketThreadOpened(state, state.getBinding(CHANNEL), { ticket: TICKET, threadId: THREAD, created: true });
  const requests = [];
  let archived = op === 'reopen';
  let destroyed = false;
  const threadData = () => ({ id: THREAD, type: discord.ChannelType.PublicThread, guild_id: GUILD, parent_id: CHANNEL, name: TICKET,
    owner_id: 'bot', thread_metadata: { archived, locked: false } });
  class Offline extends discord.Client {
    constructor(settings) {
      super({ ...settings, rest: { ...settings.rest, api: 'https://fixture.invalid', hashSweepInterval: 0, handlerSweepInterval: 0 } });
      this.rest.setToken('fixture');
      this.user = this.users._add({ id: 'bot', bot: true, username: 'fixture' });
      const guild = this.guilds._add({ id: GUILD, name: 'fixture', owner_id: 'bot', roles: [{ id: GUILD, name: 'all', permissions: '0' }] });
      guild.members._add({ user: this.user, roles: [], joined_at: '2026-01-01T00:00:00.000Z' });
      const parent = this.channels._add({ id: CHANNEL, type: discord.ChannelType.GuildText, name: 'parent', guild_id: GUILD, permission_overwrites: [] }, guild);
      parent.threads.fetchActive = async () => ({ threads: new Map() });
      this.rest.options.makeRequest = async (url, init) => {
        init.signal?.throwIfAborted();
        const route = new URL(url).pathname.replace(/^\/v\d+/, '');
        const write = init.method === WRITE[op] && !route.includes('/thread-members/');
        const status = write && requests.filter(request => request.write).length < limited ? 429 : null;
        requests.push({ ms: Date.now() - START, request: `${init.method} ${route}`, generation: state.getBinding(CHANNEL).generation,
          destroyed, write, ...(status ? { status } : {}) });
        if (status) return Response.json({ message: 'limited', global: false }, { status, headers: header ? { 'Retry-After': header } : {} });
        if (init.method === 'GET' && route.includes('/thread-members/')) return Response.json({ code: 10007, message: 'Unknown Member' }, { status: 404 });
        if (init.method === 'PUT') return new Response(null, { status: 204 });
        if (init.method === 'PATCH') archived = JSON.parse(init.body).archived;
        if (init.method === 'GET' && route.endsWith('/messages')) return Response.json([]);
        return Response.json(threadData());
      };
    }
    async login() {}
    async destroy() { destroyed = true; await super.destroy(); }
  }
  const args = { db: state.dbPath, 'state-dir': dir, 'channel-id': CHANNEL, 'native-id': NATIVE, generation: '1', 'thread-id': THREAD, ticket: TICKET };
  const launch = op === 'archive' ? threadArchive : threadOpen;
  let finished;
  const done = launch(args, { requireInstalled: () => ({ ...discord, Client: Offline }), readSecret: () => 'fixture', print() {},
    requestGatewayRecovery: () => null, deliveryWaitMs: 0 })
    .then(value => { finished = { value }; }, error => { finished = { error }; });
  await flush();
  if (rebindAtMs !== null) {
    t.mock.timers.tick(rebindAtMs);
    await flush();
    state.rebind({ ...spec, nativeId: NEXT_NATIVE }, { intakeCutoff: '1' });
  }
  for (let i = 0; i < 700; i++) {
    t.mock.timers.tick(50);
    await flush();
  }
  await done;
  return { requests, writes: requests.filter(request => request.write), finished };
}

for (const op of ['create', 'archive', 'reopen']) {
  for (const header of ['', '5']) {
    test(`a ticket ${op} answered 429 ${header ? `with Retry-After ${header}` : 'with no named wait'} sends nothing after a rebind during the wait`,
      { timeout: 60_000 }, async t => {
        const { requests, writes, finished } = await ticketWrite(t, op, { limited: 1, header, rebindAtMs: 1000 });
        t.diagnostic(JSON.stringify(writes));
        assert.deepEqual(requests.filter(request => request.generation !== 1), []);
        assert.deepEqual(writes.map(({ ms, status }) => [ms, status]), [[0, 429]]);
        assert.match(finished.error?.message ?? '', /The binding changed while the command waited on Discord/);
      });
  }

  test(`a ticket ${op} answered 429 six times sends nothing after its command ends`, { timeout: 60_000 }, async t => {
    const { requests, writes } = await ticketWrite(t, op, { limited: 6 });
    t.diagnostic(JSON.stringify(writes));
    assert.deepEqual(requests.filter(request => request.destroyed), []);
    assert.equal(writes.length, 6);
    assert.ok(writes.every(({ ms }) => ms < 30_000));
  });
}

// Every request each command made on main c13999d with no 429, as [ms, request].
const THREAD_ROUTE = `/channels/${THREAD}`;
const MEMBER_ROUTE = `${THREAD_ROUTE}/thread-members/operator`;
const MAIN = {
  create: [[0, `POST /channels/${CHANNEL}/threads`], [0, `GET ${MEMBER_ROUTE}`], [0, `GET ${THREAD_ROUTE}`], [0, `PUT ${MEMBER_ROUTE}`]],
  archive: [[0, `GET ${THREAD_ROUTE}`], [0, `PATCH ${THREAD_ROUTE}`], [0, `GET ${THREAD_ROUTE}`]],
  reopen: [[0, `GET ${THREAD_ROUTE}`], [0, `GET ${MEMBER_ROUTE}`], [0, `GET ${THREAD_ROUTE}`], [0, `PATCH ${THREAD_ROUTE}`],
    [0, `GET ${MEMBER_ROUTE}`], [0, `PUT ${MEMBER_ROUTE}`]]
};

for (const op of ['create', 'archive', 'reopen']) {
  test(`a ticket ${op} with no 429 makes the same requests as main`, { timeout: 60_000 }, async t => {
    const { requests, finished } = await ticketWrite(t, op);
    const made = requests.map(({ ms, request }) => [ms, request]);
    t.diagnostic(`MAIN ${op} ${JSON.stringify(made)} ${finished.error ? `error ${finished.error.message}` : 'ok'}`);
    assert.equal(finished.error, undefined);
    assert.deepEqual(made, MAIN[op]);
  });
}
