'use strict';

// The scan resolves literals, local initializers, concatenation, templates and path.join/resolve.
// It checks enclosing catches for missing-module or build advice markers and cannot trace imports,
// reassignment, computed paths, aliased loaders or checks reached through another function.

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

function staticRequest(node, checker, resolving = new Set()) {
  if (!node) return undefined;
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return staticRequest(node.expression, checker, resolving);
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (node.text === '__dirname' && !declaration) return path.dirname(node.getSourceFile().fileName);
    if (!declaration || !ts.isVariableDeclaration(declaration) || resolving.has(declaration)) return undefined;
    resolving.add(declaration);
    const value = staticRequest(declaration.initializer, checker, resolving);
    resolving.delete(declaration);
    return value;
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = staticRequest(node.left, checker, resolving);
    const right = staticRequest(node.right, checker, resolving);
    if (left !== undefined && right !== undefined) return left + right;
  }
  if (ts.isTemplateExpression(node)) {
    let value = node.head.text;
    for (const span of node.templateSpans) {
      const part = staticRequest(span.expression, checker, resolving);
      if (part === undefined) return undefined;
      value += part + span.literal.text;
    }
    return value;
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const { expression: receiver, name } = node.expression;
    if (!ts.isIdentifier(receiver) || receiver.text !== 'path') return undefined;
    if (name.text !== 'join' && name.text !== 'resolve') return undefined;
    const parts = node.arguments.map(part => staticRequest(part, checker, resolving));
    if (parts.some(part => part === undefined)) return undefined;
    if (name.text === 'join') return path.join(...parts);
    if (parts.some(part => path.isAbsolute(part))) return path.resolve(...parts);
  }
  return undefined;
}

function privateBuildChecks(parsed, checker) {
  const file = parsed.fileName;
  const findings = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const request = node.expression.text === 'require' ? node.arguments[0] :
        node.expression.text === 'loadRuntimeBuild' ? node.arguments[2] : undefined;
      const target = staticRequest(request, checker);
      if (target && (path.isAbsolute(target) || /^\.\.?[/\\]/.test(target)) &&
          path.resolve(path.dirname(file), target).startsWith(dist + path.sep)) {
        for (let child = node; child.parent && !ts.isFunctionLike(child); child = child.parent) {
          const parent = child.parent;
          if (!ts.isTryStatement(parent) || parent.tryBlock !== child || !parent.catchClause) continue;
          if (/MODULE_NOT_FOUND|Cannot find module|npm run build/.test(parent.catchClause.getText(parsed))) {
            const { line } = parsed.getLineAndCharacterOfPosition(node.getStart(parsed));
            findings.push(`${path.relative(root, file)}:${line + 1}`);
            break;
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(parsed);
  return findings;
}

function scan(files, sources) {
  const options = { allowJs: true, noLib: true, noResolve: true, types: [], moduleDetection: ts.ModuleDetectionKind.Force };
  const host = ts.createCompilerHost(options, true);
  if (sources) {
    host.getSourceFile = file => {
      const source = sources.get(file);
      if (source !== undefined) return ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    };
  }
  const program = ts.createProgram(files, options, host);
  const checker = program.getTypeChecker();
  return files.flatMap(file => privateBuildChecks(program.getSourceFile(file), checker)).sort();
}

test('source loaders keep CommonJS build error handling in runtime-build', () => {
  const src = path.join(root, 'src');
  const files = fs.readdirSync(src, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name))
    .map(entry => path.join(entry.parentPath, entry.name));
  assert.deepEqual(scan(files), [], 'private checks around dist loads');
});

const checkedLoad = request => `try { module.exports = require(${request}); } catch (error) {
  if (error.code !== 'MODULE_NOT_FOUND') throw error;
  throw new Error('run npm run build');
}`;

for (const [label, setup, request] of [
  ['literal', '', "'../dist/entry.js'"],
  ['variable', "const entry = '../dist/entry.js';\n", 'entry'],
  ['concatenation', "const dir = '../dist';\n", "dir + '/entry.js'"],
  ['template', "const dir = '../dist';\nconst entry = `${dir}/entry.js`;\n", 'entry'],
  ['path construction', "const path = require('node:path');\nconst dir = '../dist';\n",
    "path.join(__dirname, dir, 'entry.js')"]
]) {
  test(`the source scan catches a private check around a ${label} request`, () => {
    const file = path.join(root, 'src/scan-fixture.js');
    assert.deepEqual(scan([file], new Map([[file, setup + checkedLoad(request)]])),
      [`${path.join('src', 'scan-fixture.js')}:${setup.split('\n').length}`]);
  });
}

test('the source scan accepts shared loaders and checks for errors outside the package build', () => {
  const file = path.join(root, 'src/scan-fixture.js');
  const source = `const { loadRuntimeBuild } = require('./runtime-build');
const entry = '../dist/entry.js';
module.exports = loadRuntimeBuild(require, __filename, entry);
${checkedLoad("'dependency/dist/entry.js'")}
${checkedLoad("'../../another-package/dist/entry.js'")}`;
  assert.deepEqual(scan([file], new Map([[file, source]])), []);
});
