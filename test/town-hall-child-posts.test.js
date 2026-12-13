const assert = require('node:assert/strict');
const test = require('node:test');
const { BindingError, StateCorruptError, SurfaceState, discordNonce } = require('../src/state');
const { TownHallChildPosts } = require('../dist/state/town-hall-journal/child-posts');
const { enrollChild } = require('./agent-message-fixtures');
const { openStore, bindSource, bindTarget, bindReady, broadcastInput, TARGET, TARGET_THREAD } = require('./helpers/town-hall-receiving');

const deps = { BindingError, StateCorruptError, discordNonce };
const successor = '44444444-4444-4444-8444-444444444444';

function fixture(t, conductor = false) {
  const store = openStore(t, '217-post');
  const { state } = store;
  const source = bindSource(store);
  let target;
  if (conductor) {
    bindReady(store, { ...TARGET, conductorId: 'receiver', repoKey: 'repo:receiver' }, '160');
    target = enrollChild(state, TARGET, TARGET_THREAD, null);
  } else target = bindTarget(store);
  const { broadcast } = state.createTownHallBroadcast(broadcastInput(source, target));
  return { store, state, broadcast, packet: broadcast.recipients[0].packetId,
    posts: new TownHallChildPosts(deps, state, broadcast) };
}

test('an active reservation survives another connection, an absent owner before request can retry, and an absent owner after request needs settlement', t => {
  const { store, broadcast, posts, packet, state } = fixture(t);
  const second = new SurfaceState(state.db.location(), { machineIdReader: () => store.machineId });
  t.after(() => second.close());
  const observer = new TownHallChildPosts(deps, second, broadcast);
  const first = posts.reserve(packet);
  assert.equal(observer.reserve(packet).claimed, false);
  const absent = t.mock.method(second, 'directPostOwnerEvidence', () => ({ status: 'absent', reason: 'probe-absent' }));
  assert.equal(observer.get(packet).state, 'not_sent');
  const retry = observer.reserve(packet);
  assert.equal(retry.claimed, true);
  assert.notEqual(retry.post.attemptId, first.post.attemptId);
  assert.throws(() => posts.start(packet, first.post.attemptId, Date.now), /not owned/);
  observer.start(packet, retry.post.attemptId, Date.now);
  assert.equal(observer.reserve(packet).claimed, false);
  assert.equal(observer.get(packet).state, 'unknown');
  assert.throws(() => observer.settle(packet, retry.post.attemptId, { nonce: 'other', messageId: '1001' }), /not admissible/);
  assert.equal(observer.settle(packet, retry.post.attemptId, null).state, 'not_sent');
  absent.mock.restore();
  const next = posts.reserve(packet).post;
  posts.start(packet, next.attemptId, Date.now);
  posts.record(packet, next.attemptId, { state: 'sent', messageId: '1001' });
  assert.deepEqual([observer.get(packet).state, observer.get(packet).messageId], ['sent', '1001']);
});

test('an unknown child post does not hold a recipient rebind, unbind, or handoff', t => {
  for (const action of ['rebind', 'unbind', 'handoff']) {
    const { state, posts, packet } = fixture(t, action === 'handoff');
    const { post } = posts.reserve(packet);
    posts.start(packet, post.attemptId, Date.now);
    posts.record(packet, post.attemptId, { state: 'unknown', reason: 'connection lost' });
    const binding = state.getBinding(TARGET.channelId);
    if (action === 'rebind') state.rebind({ ...binding, nativeId: successor }, { intakeCutoff: '1002' });
    if (action === 'unbind') state.unbind(binding.channelId);
    if (action === 'handoff') state.handoffConductor({ ...binding, fromNativeId: binding.nativeId,
      fromGeneration: binding.generation, nativeId: successor, handoffId: '217-handoff', intakeCutoff: '1002' });
    assert.equal(state.getBinding(binding.channelId).generation, action === 'unbind' ? binding.generation : 2);
    assert.equal(state.getBinding(binding.channelId).active, action !== 'unbind');
    assert.equal(posts.get(packet).state, 'unknown');
  }
});
