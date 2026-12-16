const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const test = require('node:test');
const ts = require('typescript');
const root = path.join(__dirname, '..');
const baseline = {"publicExports":["THREAD_STATES","ThreadState","THREAD_DEACTIVATION_DETAILS","ThreadDeactivationDetail","THREAD_RECEIPT_KINDS","ThreadReceiptKind","THREAD_INTAKE_REASONS","ThreadIntakeReason","ThreadBinding","ThreadEnrollment","ThreadRoute","ThreadEnrollmentInput","ThreadEnrollmentCoverageProof","ThreadEnrollmentDatabase","ThreadEnrollmentState","ThreadEnrollmentDependencies","ThreadEnrollmentHandlers","createThreadEnrollmentHandlers"],"functions":[{"name":"enrollmentBoundaryMatches","sha256":"a47bf2c318ece810c40490dfccec9a74f1cf8d6a3c397bf9dd1627492941c5a3"},{"name":"rowEnrollment","sha256":"1a48c67c50050f3b9e28132f43ff58382cfbb78b8727779e1009783ecef56fed"},{"name":"maxId","sha256":"f006cf10f606195b4c0327713601f51c2839054a5bb541f4e973b0993d021361"},{"name":"currentParentHandoffCutoff","sha256":"f54541749e31aa2b375e260486047da31a35b43f8f7a2e1ad5aa9c9541f45364"},{"name":"createThreadEnrollmentHandlers","sha256":"182bd96cbbd2d38c8f7a8c1d1c976340635f937f5551337829bc37765a15d52b"}],"handlers":["getMessageRoute","enrollThread","getThreadEnrollment","listThreadEnrollments","assertEnrollmentCoverage","deactivateThreadEnrollments","retireDeletedThread","ensureAutoEnrollmentMarker","setThreadBaseline","markThreadBoundary","checkpointThread","reconcileThread","noteThreadMessage"],"constantNames":["THREAD_STATES","THREAD_DEACTIVATION_DETAILS","THREAD_RECEIPT_KINDS","THREAD_INTAKE_REASONS"],"shimHash":"82604b8678184314f314e417f926e5e5f7144d738d3460620d4809e17de0f856","configs":{"tsconfig.json":{"compilerOptions":{"target":"ES2022","module":"CommonJS","moduleResolution":"Node","strict":true,"noEmitOnError":true,"declaration":true,"rootDir":"src","outDir":"dist","skipLibCheck":true,"forceConsistentCasingInFileNames":true},"include":["src/topic.ts","src/attachments.ts","src/ordinary-codex.ts","src/ordinary-bind/channel-resolution.ts","src/ordinary-bind/gateway-capability.ts","src/native-transcript.ts","src/native.ts","src/native/codex-provider.ts","src/native/claude-provider.ts","src/native/observation.ts","src/native/final-answer.ts","src/native/contracts.ts","src/native/claude-identity.ts","src/native/errors.ts","src/native/prompts.ts","src/native/courier-program.ts","src/reply-context.ts","src/agent-message.ts","src/watcher-notice.ts","src/agent-presentation.ts","src/agent-attachment.ts","src/acknowledgment.ts","src/acknowledgment/contracts.ts","src/acknowledgment/constants.ts","src/acknowledgment/receipts.ts","src/acknowledgment/delivery.ts","src/acknowledgment/watch.ts","src/acknowledgment/pickup.ts","src/claude-channel.ts","src/claude/channel-contracts.ts","src/claude/default-mcp.ts","src/claude/socket-ownership.ts","src/claude/socket-ownership/bound-identity.ts","src/claude/socket-ownership/lock.ts","src/claude/socket-ownership/lock-owner.ts","src/claude/socket-ownership/path.ts","src/claude/socket-ownership/quarantine.ts","src/claude/socket-ownership/rendezvous.ts","src/claude/socket-ownership/types.ts","src/discord/handoff-fence.ts","src/discord/decision.ts","src/discord-interaction.ts","src/state/interaction.ts","src/state/interaction/constants.ts","src/state/interaction/contracts.ts","src/state/interaction/origin.ts","src/state/process-owner-evidence.ts","src/board-text.ts","src/state/board-refresh.ts","src/state/readback-instant.ts","src/state/board-refresh/receipt-projection.ts","src/state/board-refresh/contracts.ts","src/discord/board-refresh.ts","src/board-refresh.ts","src/state/direct-post.ts","src/state/direct-post/contracts.ts","src/state/direct-post/recovery.ts","src/state/direct-post/receipt-queries.ts","src/state/direct-post/file-preparation.ts","src/state/direct-post/outcome-identity.ts","src/state/native-reply-file.ts","src/direct-post-file.ts","src/state/agent-completion.ts","src/state/agent-completion/contracts.ts","src/state/agent-request-target-evidence.ts","src/state/agent-request-withdrawal.ts","src/state/watcher-notice.ts","src/state/watcher-notice/contracts.ts","src/state/ordinary-binding.ts","src/state/ordinary-binding/contracts.ts","src/ordinary/constants.ts","src/state/thread-enrollment.ts","src/discord/thread-enrollment.ts","src/discord/history-access.ts","src/direct-post.ts","src/direct-post/contracts.ts","src/direct-post/source.ts","src/direct-post/delivery-identity.ts","src/direct-post/request-values.ts","src/decision-canonical.ts","src/decision-canonical/contracts.ts","src/decision-canonical/process.ts","src/decision-present.ts","src/state/decision.ts","src/state/courier-route/index.ts","src/state/courier-route/guard-refusal.ts","src/state/courier-route/input.ts","src/discord/recovery-fetch.ts","src/state/agent-routing.ts","src/peer/resolution.ts","src/peer/town-hall-plan.ts","src/peer/town-hall-room-parts.ts","src/discord/reconciliation-lookups.ts","src/discord/native-proof-recovery.ts","src/state/courier-route/attempt.ts","src/state/courier-route/constants.ts","src/state/courier-route/envelope.ts","src/state/courier-route/forward.ts","src/state/courier-route/recovery.ts","src/state/courier-route/route.ts","src/state/courier-route/types.ts","src/state/decision/handlers.ts","src/state/decision/index.ts","src/state/decision/reducer.ts","src/state/decision/types.ts","src/state/town-hall-journal/index.ts","src/state/town-hall-journal/types.ts","src/state/town-hall-journal/repository.ts","src/state/town-hall-publication/index.ts","src/state/town-hall-publication/types.ts","src/state/town-hall-publication/projection.ts","src/state/town-hall-publication/repository.ts","src/state/town-hall-publication/context.ts"]},"tsconfig.typecheck.json":{"extends":"./tsconfig.json","compilerOptions":{"noEmit":true,"rootDir":"."},"include":["src/topic.ts","src/attachments.ts","src/ordinary-codex.ts","src/ordinary-bind/channel-resolution.ts","src/ordinary-bind/gateway-capability.ts","src/native-transcript.ts","src/native.ts","src/native/codex-provider.ts","src/native/claude-provider.ts","src/native/observation.ts","src/native/final-answer.ts","src/native/contracts.ts","src/native/claude-identity.ts","src/native/errors.ts","src/native/prompts.ts","src/native/courier-program.ts","src/reply-context.ts","test/types/reply-context-types.ts","src/agent-message.ts","src/watcher-notice.ts","src/agent-presentation.ts","src/agent-attachment.ts","src/acknowledgment.ts","src/acknowledgment/contracts.ts","src/acknowledgment/constants.ts","src/acknowledgment/receipts.ts","src/acknowledgment/delivery.ts","src/acknowledgment/watch.ts","src/acknowledgment/pickup.ts","src/claude-channel.ts","src/claude/channel-contracts.ts","src/claude/default-mcp.ts","src/claude/socket-ownership.ts","src/claude/socket-ownership/bound-identity.ts","src/claude/socket-ownership/lock.ts","src/claude/socket-ownership/lock-owner.ts","src/claude/socket-ownership/path.ts","src/claude/socket-ownership/quarantine.ts","src/claude/socket-ownership/rendezvous.ts","src/claude/socket-ownership/types.ts","test/types/socket-ownership.ts","src/discord/handoff-fence.ts","src/discord/decision.ts","src/discord-interaction.ts","src/state/interaction.ts","src/state/interaction/constants.ts","src/state/interaction/contracts.ts","src/state/interaction/origin.ts","src/state/process-owner-evidence.ts","src/board-text.ts","src/state/board-refresh.ts","src/state/readback-instant.ts","src/state/board-refresh/receipt-projection.ts","src/state/board-refresh/contracts.ts","src/discord/board-refresh.ts","src/board-refresh.ts","src/state/direct-post.ts","src/state/direct-post/contracts.ts","src/state/direct-post/recovery.ts","src/state/direct-post/receipt-queries.ts","src/state/direct-post/file-preparation.ts","src/state/direct-post/outcome-identity.ts","src/state/native-reply-file.ts","test/types/native-reply-file-types.ts","src/direct-post-file.ts","src/state/agent-completion.ts","src/state/agent-completion/contracts.ts","src/state/agent-request-target-evidence.ts","src/state/agent-request-withdrawal.ts","src/state/watcher-notice.ts","src/state/watcher-notice/contracts.ts","src/state/ordinary-binding.ts","src/state/ordinary-binding/contracts.ts","src/ordinary/constants.ts","src/state/thread-enrollment.ts","src/discord/thread-enrollment.ts","src/discord/history-access.ts","src/direct-post.ts","src/direct-post/contracts.ts","src/direct-post/source.ts","src/direct-post/delivery-identity.ts","src/direct-post/request-values.ts","src/decision-canonical.ts","src/decision-canonical/contracts.ts","src/decision-canonical/process.ts","src/decision-present.ts","src/state/decision.ts","src/state/courier-route/index.ts","src/state/courier-route/guard-refusal.ts","src/state/courier-route/input.ts","test/courier-route-types.ts","test/topic-types.ts","test/types/attachments.ts","test/types/agent-presentation.ts","test/types/agent-attachment.ts","test/types/agent-completion-types.ts","test/ordinary-codex-types.ts","test/ordinary-claude-types.ts","test/ordinary-channel-resolution-types.ts","test/gateway-capability-types.ts","test/native-transcript-types.ts","test/native-types.ts","test/agent-message-types.ts","test/watcher-notice-types.ts","test/acknowledgment-types.ts","test/claude-channel-types.ts","test/handoff-fence-types.ts","test/cs-interaction-types.ts","test/board-refresh-types.ts","test/direct-post-state-types.ts","test/ordinary-binding-types.ts","test/issue-thread-types.ts","test/direct-post-types.ts","test/decision-types.ts","test/discord-decision-types.ts","src/discord/recovery-fetch.ts","src/state/agent-routing.ts","src/peer/resolution.ts","src/peer/town-hall-plan.ts","src/peer/town-hall-room-parts.ts","test/types/town-hall-room-parts-types.ts","test/types/peer-resolution-types.ts","src/discord/reconciliation-lookups.ts","test/discord/recovery-fetch-consumer-types.ts","src/discord/native-proof-recovery.ts","test/discord/native-proof-recovery-types.ts","test/discord/native-proof-recovery-consumer-types.ts","test/discord/native-proof-recovery-public-types.ts","test/discord/native-proof-recovery-contract-types.ts","test/discord/recovery-fetch-types.ts","src/state/courier-route/attempt.ts","src/state/courier-route/constants.ts","src/state/courier-route/envelope.ts","src/state/courier-route/forward.ts","src/state/courier-route/recovery.ts","src/state/courier-route/route.ts","src/state/courier-route/types.ts","src/state/decision/handlers.ts","src/state/decision/index.ts","src/state/decision/reducer.ts","src/state/decision/types.ts","src/state/town-hall-journal/index.ts","src/state/town-hall-journal/types.ts","src/state/town-hall-journal/repository.ts","test/types/town-hall-journal-types.ts","src/state/town-hall-publication/index.ts","src/state/town-hall-publication/types.ts","src/state/town-hall-publication/projection.ts","src/state/town-hall-publication/repository.ts","src/state/town-hall-publication/context.ts","test/types/town-hall-publication-types.ts","test/types/town-hall-publication-parts-types.ts"]}},"package":{"name":"discord-surface","version":"0.1.0","private":true,"type":"commonjs","engines":{"node":">=22.13.0 <23.0.0"},"bin":{"discord-surface":"src/cli.js"},"files":["README.md","INSTALL.md","src/","dist/"],"scripts":{"build":"tsc -p tsconfig.json","typecheck":"tsc -p tsconfig.typecheck.json","package-smoke":"node scripts/package-smoke.js","start":"node src/cli.js start","prepack":"npm run build","test":"npm run build && npm run typecheck && node --test --test-concurrency=1 test/agent-message.test.js test/agent-message-intake.test.js test/agent-message-sender.test.js test/agent-message-routing.test.js test/agent-message-results.test.js test/agent-routing-migration.test.js test/agent-routing-retry.test.js test/agent-routing-result.test.js test/agent-completion.test.js test/agent-request-withdrawal.test.js test/agent-attachment-metadata.test.js test/agent-attachment-recovery.test.js test/agent-attachment-cancellation.test.js test/agent-attachment-fetch.test.js test/agent-attachment-readiness.test.js test/agent-attachment-scoped-recovery.test.js test/agent-attachment-stale-generation.test.js test/courier-route.test.js test/courier-guard.test.js test/courier-input.test.js test/courier-input-wiring.test.js test/gateway-courier-identity.test.js test/topic.test.js test/attachments.test.js test/surface-intake.test.js test/surface-ack-delivery.test.js test/surface-ack-recovery.test.js test/surface-owner-admission.test.js test/surface-owner-observation.test.js test/surface-gateway-transport.test.js test/surface-claude-delivery.test.js test/surface-reply-authorization.test.js test/surface-native-observation.test.js test/surface-schema.test.js test/surface-recovery-custody.test.js test/surface-startup-recovery.test.js test/surface-recovered-observer.test.js test/surface-owner-ordering.test.js test/surface-static-handoff.test.js test/surface-handoff-transactions.test.js test/successor-custody.test.js test/surface-handoff-process.test.js test/surface-provision.test.js test/surface-liaison.test.js test/native-transcript.test.js test/native-prompts.test.js test/direct-post.test.js test/direct-post-publication.test.js test/direct-post-recovery.test.js test/direct-post-diagnostics.test.js test/native-reply-file-delivery.test.js test/native-reply-file-custody.test.js test/native-reply-file-cli.test.js test/cli-repeated-flags.test.js test/native-reply-file-staging.test.js test/native-reply-file-concurrency.test.js test/native-reply-file-capacity.test.js test/native-reply-file-retry.test.js test/board-refresh-basic.test.js test/board-refresh-recovery.test.js test/board-refresh-lifecycle.test.js test/board-refresh-contention.test.js test/board-recovery-timestamps.test.js test/topic-recovery-timestamps.test.js test/ordinary-channel-resolution.test.js test/ordinary-codex-contracts.test.js test/ordinary-codex-binding.test.js test/ordinary-codex-proof-recovery.test.js test/ordinary-codex-adoption.test.js test/ordinary-codex-relocation.test.js test/ordinary-codex-handoff.test.js test/ordinary-codex-handoff-fences.test.js test/ordinary-codex-teardown.test.js test/ordinary-codex-identity.test.js test/ordinary-codex-preflight.test.js test/ordinary-codex-reconnect.test.js test/ordinary-codex-checkpoints.test.js test/ordinary-codex-wake.test.js test/ordinary-claude.test.js test/qualified-adoption-reader-bind.test.js test/qualified-adoption-parent-child.test.js test/qualified-adoption-native-inventory.test.js test/claude-conductor-attach.test.js test/claude-socket-recovery.test.js test/claude-socket-recovery-fallback.test.js test/claude-socket-recovery-namespace.test.js test/claude-socket-recovery-preparation.test.js test/claude-socket-recovery-locks.test.js test/claude-socket-recovery-lifecycle.test.js test/claude-socket-recovery-qualification.test.js test/claude-socket-recovery-cleanup.test.js test/claude-pickup-contract.test.js test/cs-interaction.test.js test/issue-thread-state.test.js test/issue-thread-admission.test.js test/issue-thread-recovery.test.js test/issue-thread-custody.test.js test/issue-thread-checkpoint.test.js test/intake-recovery.test.js test/intake-recovery-followup.test.js test/intake-reconcile-deadline.test.js test/intake-closing-custody.test.js test/discord-decision.test.js test/decision-canonical.test.js test/decision-present.test.js test/decision-state.test.js test/decision-state-winner.test.js test/decision-state-interaction.test.js test/decision-native.test.js test/watcher-notice.test.js test/claude-socket-lock-custody.test.js test/fixture-publication.test.js test/acknowledgment-ownership.test.js test/state-interaction-ownership.test.js test/claude-socket-terminal-custody.test.js test/claude-listener-terminal-custody.test.js test/successor-authority.test.js test/courier-retirement-order.test.js test/courier-public-recovery.test.js test/watcher-retired-recovery.test.js test/courier-guard-recovery.test.js test/courier-unloaded-delivery.test.js test/native-proof-classification.test.js test/native-proof-handoff.test.js test/native-proof-interruption.test.js test/native-proof-lifecycle.test.js test/native-proof-scheduled-retry.test.js test/native-proof-shared-deadline.test.js test/peer-resolution.test.js test/town-hall-plan.test.js test/town-hall-journal.test.js test/town-hall-publication.test.js test/peer-caller.test.js test/peer-service-caller.test.js test/peer-service-custody.test.js test/peer-service-routing.test.js test/peer-service-readiness.test.js test/peer-inventory.test.js test/peer-mcp.test.js test/peer-post.test.js test/direct-post-attempt-projection.test.js test/peer-attempt-result.test.js test/direct-post-reader-inventory.test.js test/binding-retirement-custody.test.js test/binding-retirement-policy.test.js test/binding-retirement-writer-inventory.test.js test/peer-source-inventory.test.js test/peer-source-snapshot.test.js test/reply-context.test.js test/claude-submitted-reoffer.test.js test/cli-native-completion-owner.test.js test/cli-provision-owner.test.js test/cli-binding-owner.test.js test/cli-recovery-owner.test.js test/state-message-recovery-owner.test.js test/cli-command-cleanup.test.js test/cli-command-cleanup-owner.test.js test/gateway-live-attachment-owner.test.js test/state-transport-receipt-owner.test.js test/state-provision-intent-owner.test.js test/state-intake-watermark-owner.test.js test/codex-watcher-notice.test.js test/codex-watcher-caller.test.js test/production-owner-registration.test.js test/gateway-transport-receipt-owner.test.js test/gateway-recovery-waiter-owner.test.js test/cli-board-refresh-owner.test.js test/packet-field-owner.test.js test/town-hall-publication-parts.test.js test/process-owner-identity.test.js test/town-hall-room-parts.test.js test/owner-probe-custody.test.js test/process-owner-evidence.test.js test/self-refusal/owner.test.js test/process-owner-alias.test.js test/gateway-failed-start-custody.test.js test/intake-startup-isolation.test.js test/intake-startup-composition.test.js test/intake-submitted-wake.test.js test/gateway-lifecycle-owner.test.js test/state-readiness-owner.test.js test/state-configuration-owner.test.js"},"dependencies":{"@modelcontextprotocol/sdk":"1.30.0","discord.js":"14.27.0","zod":"3.25.76"},"devDependencies":{"typescript":"5.9.3"}}};
const added = ['src/state/thread-enrollment/contracts.ts', 'src/state/thread-enrollment/handlers.ts'];
const text = file => fs.readFileSync(path.join(root, file), 'utf8');
const digest = value => crypto.createHash('sha256').update(value).digest('hex');
const parse = file => {
  const tree = ts.createSourceFile(file, text(file), ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  assert.equal(tree.parseDiagnostics.length, 0);
  return tree;
};
const exported = node => node.modifiers?.some(modifier => modifier.kind === ts.SyntaxKind.ExportKeyword);
const exportsOf = tree => tree.statements.flatMap(node => {
  if (ts.isExportDeclaration(node)) {
    assert.ok(node.exportClause && ts.isNamedExports(node.exportClause));
    return node.exportClause.elements.map(item => item.name.text);
  }
  if (!exported(node)) return [];
  if (ts.isVariableStatement(node)) return node.declarationList.declarations.map(item => item.name.getText(tree));
  return [node.name.text];
});
const facade = () => require(path.join(root, 'src/state/thread-enrollment.js'));
const contracts = () => require(path.join(root, 'dist/state/thread-enrollment/contracts.js'));
const handlers = () => require(path.join(root, 'dist/state/thread-enrollment/handlers.js'));

// Keys computed at runtime are outside this source inventory.
function literalText(node) {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) || ts.isTemplateTail(node) || ts.isRegularExpressionLiteral(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return literalText(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literalText(node.left);
    const right = literalText(node.right);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const { expression, literal } of node.templateSpans) {
      const value = literalText(expression);
      if (value === undefined) return undefined;
      text += value + literal.text;
    }
    return text;
  }
  return undefined;
}

test('facade preserves the public export set', () => {
  assert.deepEqual(exportsOf(parse('src/state/thread-enrollment.ts')).sort(), [...baseline.publicExports].sort());
});
test('contracts keep one shared constant allocation', () => {
  const declarations = file => {
    const tree = parse(file);
    return tree.statements.filter(ts.isVariableStatement).flatMap(node => node.declarationList.declarations.map(item => item.name.getText(tree))).filter(name => baseline.constantNames.includes(name));
  };
  assert.deepEqual(declarations(added[0]), baseline.constantNames);
  assert.deepEqual(declarations(added[1]), []);
  assert.deepEqual(declarations('src/state/thread-enrollment.ts'), []);
  for (const name of baseline.constantNames) assert.strictEqual(facade()[name], contracts()[name]);
});
test('handler bodies match the recorded enrollment implementation', () => {
  const tree = parse(added[1]);
  assert.deepEqual(tree.statements.filter(ts.isFunctionDeclaration).map(node => ({ name: node.name.text, sha256: digest(node.getText(tree)) })), baseline.functions);
});
test('factory preserves all enrollment handler names', () => {
  const tree = parse(added[1]);
  const factory = tree.statements.find(node => ts.isFunctionDeclaration(node) && node.name.text === 'createThreadEnrollmentHandlers');
  const declaration = factory.body.statements.filter(ts.isVariableStatement).flatMap(node => [...node.declarationList.declarations]).find(node => node.name.getText(tree) === 'handlers');
  assert.ok(ts.isObjectLiteralExpression(declaration.initializer));
  assert.deepEqual(declaration.initializer.properties.map(node => node.name.getText(tree)), baseline.handlers);
});
test('private helpers remain internal', () => {
  assert.deepEqual(exportsOf(parse(added[1])), ['createThreadEnrollmentHandlers']);
  const names = exportsOf(parse(added[0]));
  assert.ok(names.includes('SqlRow'));
  assert.ok(!names.includes('SqlStatement'));
  assert.ok(!names.includes('ErrorConstructor'));
});
test('compatibility shim preserves module identity', () => {
  assert.equal(digest(text('src/state/thread-enrollment.js')), baseline.shimHash);
  assert.strictEqual(facade().createThreadEnrollmentHandlers, handlers().createThreadEnrollmentHandlers);
});
test('both type gates register the extracted owners exactly once', () => {
  for (const file of ['tsconfig.json', 'tsconfig.typecheck.json']) {
    const include = JSON.parse(text(file)).include;
    for (const owner of [...added, 'src/state/thread-enrollment/refusals.ts']) {
      assert.equal(include.filter(entry => entry === owner).length, 1, `${file} registers ${owner} once`);
    }
  }
});

test('thread state writers and unavailable decisions stay in their enrollment owners', () => {
  const found = {};
  const discovery = {};
  function check(directory) {
    for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
      const file = `${directory}/${entry.name}`;
      if (entry.isDirectory()) { check(file); continue; }
      if (!/\.[jt]s$/.test(file)) continue;
      const tree = parse(file);
      const sites = [];
      const scan = node => {
        if (ts.isCallExpression(node)) {
          const spelling = node.expression.getText(tree);
          const values = [...node.arguments].map(argument => argument.getText(tree));
          const sql = /\.(?:prepare|exec)$/.test(spelling) ? literalText(node.arguments[0]) ?? values[0] ?? '' : '';
          if (spelling === 'scanEnrollmentParents' ||
              (file === 'src/discord/startup-thread-enrollment.js' &&
                /^(isAutoEnrollableThread|assertPublicThreadMetadata|enrollPublicThread)$/.test(spelling))) {
            (discovery[file] ??= []).push(spelling);
          }
          if ((/\bmarkThreadBoundary$/.test(spelling) || spelling === 'boundary') &&
              values.some(value => /\b(UNAVAILABLE|failedThreadLookupState|failedDeliveryLookupState)\b|^'unavailable'$/.test(value))) {
            sites.push('unavailable');
          }
          if (/UPDATE\s+thread_enrollments\s+SET[\s\S]*?\bstate\s*=/i.test(sql)) {
            sites.push('state writer');
          }
          if (/\b(?:(?:INSERT(?: OR \w+)?|REPLACE) INTO|DELETE FROM)\s+thread_enrollments\b/i.test(sql)) {
            sites.push('enrollment writer');
          }
          if (spelling === 'endThreadRefusal') sites.push('refusal exit');
        }
        ts.forEachChild(node, scan);
      };
      scan(tree);
      if (sites.length) found[file] = sites;
    }
  }
  check('src');
  assert.deepEqual(found, {
    'src/discord.js': ['unavailable'],
    'src/discord/outbound-delivery.js': ['unavailable'],
    'src/discord/thread-enrollment.ts': ['unavailable', 'unavailable', 'unavailable'],
    'src/state/ordinary-binding.ts': ['refusal exit'],
    'src/state/thread-enrollment/handlers.ts': [
      'enrollment writer', 'refusal exit', 'state writer', 'refusal exit', 'refusal exit',
      'state writer', 'state writer', 'refusal exit', 'state writer', 'refusal exit', 'state writer'
    ],
    'src/state/thread-enrollment/refusals.ts': ['refusal exit']
  });
  assert.deepEqual(discovery, {
    'src/discord/reconnect-thread-discovery.js': ['scanEnrollmentParents'],
    'src/discord/startup-thread-enrollment.js': [
      'isAutoEnrollableThread', 'assertPublicThreadMetadata', 'enrollPublicThread',
      'scanEnrollmentParents', 'scanEnrollmentParents'
    ]
  });
});

test('refusal metadata keys and writes stay in their owners', () => {
  const namespace = /thread-access-refused:|thread-refusal-budget|thread-refusal-message:/;
  const owner = 'src/state/thread-enrollment/refusals.ts';
  const held = 'src/state/thread-enrollment/refused-messages.js';
  const found = {};
  for (const entry of fs.readdirSync(path.join(root, 'src'), { recursive: true, withFileTypes: true })) {
    if (!entry.isFile() || !/\.[jt]s$/.test(entry.name)) continue;
    const file = path.relative(root, path.join(entry.parentPath, entry.name));
    const tree = parse(file);
    const sites = [];
    function scan(node) {
      if (namespace.test(literalText(node) ?? '')) sites.push('refusal key');
      if (ts.isIdentifier(node) && node.text === 'REFUSED_MESSAGE_PREFIX') {
        assert.ok([owner, held].includes(file), `refused message prefix used outside its owners in ${file}`);
      }
      if (ts.isCallExpression(node) && [owner, held].includes(file) && /\.(?:prepare|exec)$/.test(node.expression.getText(tree)) &&
          /\b(?:INSERT(?: OR \w+)? INTO|UPDATE|DELETE FROM)\s+meta\b/i.test(
            literalText(node.arguments[0]) ?? node.arguments[0]?.getText(tree) ?? '')) {
        let writer = node.parent;
        while (writer && !ts.isFunctionDeclaration(writer)) writer = writer.parent;
        sites.push(`meta writer: ${writer?.name?.text}`);
      }
      ts.forEachChild(node, scan);
    }
    scan(tree);
    if (sites.length) found[file] = sites;
  }
  assert.deepEqual(found, {
    [owner]: ['refusal key', 'refusal key', 'refusal key', 'meta writer: put',
      'meta writer: endThreadRefusal', 'meta writer: endThreadRefusal', 'meta writer: endThreadRefusal', 'meta writer: budget'],
    [held]: ['meta writer: stageRefusedMessage', 'meta writer: finishRefusedMessages']
  });
});

test('registered runner includes the owner suite once', () => {
  const testCommand = JSON.parse(text('package.json')).scripts.test;
  const suite = 'test/state-thread-enrollment-owner.test.js';
  assert.equal(testCommand.split(/\s+/).filter(entry => entry === suite).length, 1);
});
