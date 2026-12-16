'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

// Exact diagnostic, SQL and argv text that starts with a command name by coincidence.
const nonCommands = [
  'src/cli/binding-commands.js rebind channel is outside the configured guild',
  'src/cli/binding-commands.js unbind channel does not match the ordinary binding',
  'src/cli/conductor-handoff.js handoff channel is outside the configured vendor category',
  'src/cli/conductor-handoff.js handoff channel topic does not match the locally bound conductor address',
  'src/cli/conductor-handoff.js handoff channel does not match the static conductor address',
  'src/cli/ordinary-handoff.js handoff channel does not match the ordinary binding',
  'src/discord/channel-provisioning.js provision marker exists under the wrong category',
  'src/discord/channel-provisioning.js provision intent is unresolved. Rerun without --channel-id to find the matching provision marker, then use the reported --channel-id.',
  'src/discord/channel-provisioning.js provision intent is unresolved and has no reconciled Discord channel; use explicit --channel-id adoption before retrying',
  'src/discord/operator-town-hall.js post could not be sent',
  'src/native/prompts.ts agent-send --agent-presentation',
  'src/peer/post.js post role must be announce, board or child',
  'src/peer/server.js mcp requires --provider codex or claude',
  'src/state/binding-lifecycle.js rebind source changed while posting the Discord fence; run',
  'src/state/binding-lifecycle.js rebind source identity is stale',
  'src/state/binding-lifecycle.js unbind source identity is stale',
  'src/state/binding-lifecycle.js unbind source identity is stale',
  'src/state/binding-lifecycle.js handoff ID is already used for a different successor',
  'src/state/binding-lifecycle.js handoff source identity is stale',
  'src/state/binding-lifecycle.js handoff source identity is stale',
  'src/state/conductor-custody.js handoff source identity is stale',
  'src/state/ordinary-binding.ts handoff ID is already used for a different successor',
  'src/state/ordinary-binding.ts handoff enrollment proof cannot be validated',
  'src/state/provision-intents.js provision intent does not match the requested identity',
  'src/state/provision-intents.js provision intent is unknown',
  "src/state/schema/creation.js status TEXT NOT NULL CHECK(status IN ('in_flight', 'unknown', 'published', 'not_published')),",
  "src/state/schema/migration.js status TEXT NOT NULL CHECK(status IN ('in_flight', 'unknown', 'published', 'not_published')),",
  "src/state/schema/migration.js status TEXT NOT NULL CHECK(status IN ('in_flight', 'unknown', 'published', 'not_published')),",
  'src/state/store-compaction.js stop every process that uses the store and rename it over',
  'src/state/thread-enrollment/handlers.ts handoff enrollment proof is invalid',
  'src/state/thread-enrollment/handlers.ts handoff enrollment proof is invalid'
];

function parse(file) {
  return ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
}

function cliCommands() {
  const cli = parse('src/cli.js');
  const commands = cli.statements.filter(ts.isVariableStatement)
    .flatMap(statement => [...statement.declarationList.declarations])
    .find(declaration => declaration.name.getText(cli) === 'PUBLIC_COMMANDS')?.initializer;
  assert.ok(commands && ts.isStringLiteralLike(commands), 'find the CLI command list in src/cli.js');
  return commands.text.split(',').map(entry => entry.trim()).filter(Boolean);
}

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) yield file;
  }
}

function formatsStart(node) {
  let argument = ts.isTemplateHead(node) ? node.parent : node;
  let parent = argument.parent;
  while (ts.isParenthesizedExpression(parent) ||
      (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken && parent.left === argument)) {
    argument = parent;
    parent = argument.parent;
  }
  const call = parent;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
  if (call.expression.text === 'printedCommand') return call.arguments[0] === argument;
  return call.expression.text === 'createFenceCommand' && call.arguments[1] === argument;
}

// This checks JS/TS literal pieces and their line starts. It cannot resolve variables,
// a name split across pieces, commands embedded in prose, or names without a following space.
test('literal pieces that start with a CLI command name the program', () => {
  const commands = cliCommands();
  const remainingNonCommands = [...nonCommands];
  const bareCommands = [];
  for (const file of sourceFiles('src')) {
    const source = parse(file);
    function visit(node) {
      if (ts.isStringLiteral(node) || ts.isTemplateLiteralToken(node)) {
        for (const [index, lineText] of node.text.split('\n').entries()) {
          const text = lineText.trimStart().replace(/^`/, '');
          if (!commands.some(command => text.startsWith(`${command} `) || text.startsWith(`${command}\t`))) continue;
          if (index === 0 && formatsStart(node)) continue;
          const exception = remainingNonCommands.indexOf(`${file.split(path.sep).join('/')} ${lineText.trim()}`);
          if (exception !== -1) {
            remainingNonCommands.splice(exception, 1);
            continue;
          }
          const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
          bareCommands.push(`${file}:${line + 1} ${lineText.trim()}`);
        }
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(bareCommands, [], 'prefix bare CLI commands with discord-surface');
});
