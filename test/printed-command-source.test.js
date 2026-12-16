'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');

function parse(file) {
  return ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
}

function cliCommands() {
  const cli = parse('src/cli.js');
  const main = cli.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'main');
  const dispatch = main?.body?.statements.find(node => ts.isSwitchStatement(node) && node.expression.getText(cli) === 'command');
  assert.ok(dispatch, 'find the CLI command dispatch in src/cli.js');
  return new Set(dispatch.caseBlock.clauses.filter(ts.isCaseClause).map(clause => {
    assert.ok(ts.isStringLiteral(clause.expression), 'read the name of every CLI command');
    return clause.expression.text;
  }));
}

function* sourceFiles(directory) {
  for (const entry of fs.readdirSync(path.join(root, directory), { withFileTypes: true })) {
    const file = path.join(directory, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(file);
    else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name)) yield file;
  }
}

function formatsArgument(node) {
  const call = node.parent;
  if (!ts.isCallExpression(call) || !ts.isIdentifier(call.expression)) return false;
  if (call.expression.text === 'printedCommand') return call.arguments[0] === node;
  return call.expression.text === 'createFenceCommand' && call.arguments[1] === node;
}

function literalText(node) {
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) {
    return node.head.text + node.templateSpans.map(span => '${…}' + span.literal.text).join('');
  }
  return '';
}

function isNativeArgvFragment(file, node) {
  // The native prompt names the subcommand inside a separately supplied argv vector.
  return file === path.join('src', 'native', 'prompts.ts') && ts.isVariableDeclaration(node.parent) &&
    ts.isIdentifier(node.parent.name) && node.parent.name.text === 'replyCommand';
}

test('CLI command literals with flags name the program', () => {
  const commands = cliCommands();
  const bareCommands = [];
  for (const file of sourceFiles('src')) {
    const source = parse(file);
    function visit(node) {
      for (const [index, lineText] of literalText(node).split('\n').entries()) {
        const command = /^\s*`?([\w-]+)[ \t]+--?(?=[\w${])/.exec(lineText)?.[1];
        if (!commands.has(command) || isNativeArgvFragment(file, node)) continue;
        if (index === 0 && formatsArgument(node)) continue;
        const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
        bareCommands.push(`${file}:${line + 1} ${lineText.trim()}`);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
  assert.deepEqual(bareCommands, [], 'prefix bare CLI commands with discord-surface');
});
