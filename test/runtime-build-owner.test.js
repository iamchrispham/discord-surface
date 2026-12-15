'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

const root = path.resolve(__dirname, '..');
const dist = path.join(root, 'dist');

function privateBuildChecks(file, source) {
  const parsed = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  const findings = [];
  function visit(node) {
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const request = node.expression.text === 'require' ? node.arguments[0] :
        node.expression.text === 'loadRuntimeBuild' ? node.arguments[2] : undefined;
      if (request && ts.isStringLiteralLike(request) &&
          path.resolve(path.dirname(file), request.text).startsWith(dist + path.sep)) {
        for (let child = node; child.parent; child = child.parent) {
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

test('source loaders keep CommonJS build error handling in runtime-build', () => {
  const src = path.join(root, 'src');
  const findings = fs.readdirSync(src, { recursive: true, withFileTypes: true })
    .filter(entry => entry.isFile() && /\.[cm]?[jt]s$/.test(entry.name))
    .flatMap(entry => {
      const file = path.join(entry.parentPath, entry.name);
      return privateBuildChecks(file, fs.readFileSync(file, 'utf8'));
    });
  assert.deepEqual(findings.sort(), [], 'private checks around dist loads');
});
