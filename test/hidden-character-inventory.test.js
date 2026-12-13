'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.join(__dirname, '..', 'src');
const owner = path.join(root, 'hidden-characters.ts');
const category = /^(?:(?:gc|General_Category)=)?(?:Cf|Format|Zl|Line_Separator|Zp|Paragraph_Separator)$|^Bidi_Control$/;
const guardedCharacter = /[\p{Cf}\p{Zl}\p{Zp}]/u;

function codePoint(token) {
  if (/^\\(?:u[\da-f]{4}|u\{[\da-f]{1,6}\}|x[\da-f]{2})$/i.test(token)) {
    return Number.parseInt(token.slice(2).replace(/[{}]/g, ''), 16);
  }
  if (/^\\u[\da-f]{4}\\u[\da-f]{4}$/i.test(token)) {
    return String.fromCharCode(
      Number.parseInt(token.slice(2, 6), 16),
      Number.parseInt(token.slice(8), 16),
    ).codePointAt(0);
  }
  return token.startsWith('\\') ? undefined : token.codePointAt(0);
}

function containsGuardedClass(pattern) {
  for (const [, body] of pattern.matchAll(/\\[\s\S]|\[((?:\\[\s\S]|[^\\\]])*)\]/g)) {
    if (body === undefined) continue;
    const tokens = [...body.matchAll(/\\[pP]\{[^}]+\}|\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|\\u\{[\da-fA-F]+\}|\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\[\s\S]|./gsu)]
      .map(([token]) => token);
    for (let index = 0; index < tokens.length; index += 1) {
      const token = tokens[index];
      if (/^\\[pP]\{/.test(token) && category.test(token.slice(3, -1))) return true;
      const first = codePoint(token);
      if (first === undefined) continue;
      const rangeEnd = tokens[index + 1] === '-' && tokens[index + 2] !== undefined
        ? codePoint(tokens[index + 2])
        : undefined;
      for (let point = first; point <= Math.min(rangeEnd ?? first, 0x10ffff); point += 1) {
        if (guardedCharacter.test(String.fromCodePoint(point))) return true;
      }
    }
  }
  return false;
}

function staticString(node, checker, parents = new Set()) {
  if (!node || parents.has(node)) return undefined;
  const visited = new Set(parents).add(node);
  const read = expression => staticString(expression, checker, visited);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return read(node.expression);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = read(node.left);
    const right = read(node.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      const part = read(span.expression);
      if (part === undefined) return undefined;
      value += part + span.literal.text;
    }
    return value;
  }
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return read(declaration.initializer);
    }
  }
  return undefined;
}

test('only the hidden character owner defines display classes under src/', () => {
  const files = fs.readdirSync(root, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile())
    .map(entry => path.join(entry.parentPath, entry.name))
    .filter(file => file !== owner)
    .sort();
  const scripts = files.filter(file => /\.[cm]?[jt]sx?$/.test(file));
  const program = ts.createProgram(scripts, { allowJs: true, noLib: true, noResolve: true, types: [] });
  const checker = program.getTypeChecker();
  const violations = [];
  for (const file of program.getSourceFiles()) {
    function visit(node) {
      let pattern;
      if (ts.isRegularExpressionLiteral(node)) {
        const literal = node.getText(file);
        pattern = literal.slice(1, literal.lastIndexOf('/'));
      } else if ((ts.isNewExpression(node) || ts.isCallExpression(node)) &&
          ts.isIdentifier(node.expression) && node.expression.text === 'RegExp') {
        pattern = staticString(node.arguments?.[0], checker);
      }
      if (pattern !== undefined && containsGuardedClass(pattern)) {
        const { line } = file.getLineAndCharacterOfPosition(node.getStart(file));
        violations.push(path.relative(root, file.fileName) + ':' + (line + 1));
      }
      ts.forEachChild(node, visit);
    }
    visit(file);
  }
  const scriptFiles = new Set(scripts);
  for (const file of files.filter(file => !scriptFiles.has(file))) {
    const lines = fs.readFileSync(file, 'utf8').split('\n');
    for (const [index, line] of lines.entries()) {
      if (containsGuardedClass(line) || containsGuardedClass(line.replaceAll('\\\\', '\\'))) {
        violations.push(path.relative(root, file) + ':' + (index + 1));
      }
    }
  }
  assert.deepEqual(violations, []);
});
