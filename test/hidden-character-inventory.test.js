'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const ts = require('typescript');

// Reads regex literals and static RegExp patterns, including String and globalThis.String
// character-code calls, String.raw templates with static string substitutions, and explicit undefined flags.
// Constructor aliases, Reflect.construct, .source reads, and runtime-computed patterns are out of scope.
const category = /^(?:(?:gc|General_Category)=)?(?:Cf|Format|Zl|Line_Separator|Zp|Paragraph_Separator)$|^Bidi_Control$/;
const guardedCharacter = /[\p{Cf}\p{Zl}\p{Zp}]/u;
const controlCategory = /^(?:(?:gc|General_Category)=)?(?:Cc|Control|cntrl)$/;
const nonLayoutControl = /[^\P{Cc}\t-\r]/u;
const controlEscapes = new Map([
  ['\\0', 0], ['\\t', 9], ['\\n', 10], ['\\v', 11], ['\\f', 12], ['\\r', 13],
]);

function codePoint(token, inClass, legacy) {
  if (controlEscapes.has(token)) return controlEscapes.get(token);
  if (legacy && token.startsWith('\\u{')) return undefined;
  if (/^\\(?:u[\da-f]{4}|u\{[\da-f]+\}|x[\da-f]{2})$/i.test(token)) {
    return Number.parseInt(token.slice(2).replace(/[{}]/g, ''), 16);
  }
  if (/^\\u[\da-f]{4}\\u[\da-f]{4}$/i.test(token)) {
    return String.fromCharCode(
      Number.parseInt(token.slice(2, 6), 16),
      Number.parseInt(token.slice(8), 16),
    ).codePointAt(0);
  }
  if (/^\\c[A-Za-z]$/.test(token) || (legacy && inClass && /^\\c[0-9_]$/.test(token))) {
    return token.charCodeAt(2) % 32;
  }
  if (inClass && token === '\\b') return 8;
  if (!token.startsWith('\\')) return token.codePointAt(0);
  const escaped = token.slice(1);
  if (guardedCharacter.test(escaped) || (legacy && /^\p{Cc}$/u.test(escaped))) return escaped.codePointAt(0);
  return undefined;
}

function classDepthAfter(token, depth, unicodeSets) {
  if (token === '[' && (depth === 0 || unicodeSets)) return depth + 1;
  if (token === ']' && depth > 0) return depth - 1;
  return depth;
}

function legacyOctalTokens(tokens) {
  const escapes = new Map();
  let depth = 0;
  let captureCount = 0;
  for (const [index, token] of tokens.entries()) {
    depth = classDepthAfter(token, depth, false);
    if (/^\\[0-7]/.test(token)) escapes.set(index, depth > 0);
    if (depth === 0 && token === '(') {
      const namedGroup = tokens[index + 2] === '<' && !['=', '!'].includes(tokens[index + 3]);
      if (tokens[index + 1] !== '?' || namedGroup) captureCount += 1;
    }
  }
  return tokens.flatMap((token, index) => {
    if (!escapes.has(index)) return token;
    const backreference = !escapes.get(index) && token[1] !== '0' && Number(token.slice(1)) <= captureCount;
    if (backreference) return token;
    const octal = /^\\(?:[0-3][0-7]{0,2}|[4-7][0-7]?)/.exec(token)[0];
    const hex = Number.parseInt(octal.slice(1), 8).toString(16).padStart(2, '0');
    return ['\\x' + hex, ...token.slice(octal.length)];
  });
}

function containsGuardedCharacter(pattern, flags, { property = category, character = guardedCharacter } = {}) {
  const unicodeSets = flags?.includes('v');
  const tokens = pattern.match(/\\[pP]\{[^}]+\}|\\u[dD][89aAbB][\da-fA-F]{2}\\u[dD][c-fC-F][\da-fA-F]{2}|\\u\{[\da-fA-F]+\}|\\u[\da-fA-F]{4}|\\x[\da-fA-F]{2}|\\c[A-Za-z0-9_]|\\[0-9]+|\\[\s\S]|./gsu) ?? [];
  const legacy = flags !== undefined && !/[uv]/.test(flags);
  const members = legacy && tokens.some(token => /^\\[0-7]/.test(token)) ? legacyOctalTokens(tokens) : tokens;
  let depth = 0;
  for (let index = 0; index < members.length; index += 1) {
    const token = members[index];
    const nextDepth = classDepthAfter(token, depth, unicodeSets);
    if (nextDepth !== depth) {
      depth = nextDepth;
      continue;
    }
    if (unicodeSets && depth > 0 && (token === '-' || token === '&') && members[index + 1] === token) {
      index += 1;
      continue;
    }
    // The format inventory also forbids property spelling without Unicode mode.
    if (/^\\[pP]\{/.test(token) && property.test(token.slice(3, -1)) && (!legacy || property === category)) return true;
    const first = codePoint(token, depth > 0, legacy);
    if (first === undefined) continue;
    const end = members[index + 2];
    const rangeEnd = depth > 0 && members[index + 1] === '-' && end !== undefined && end !== ']' &&
        !(unicodeSets && (end === '[' || end === '-'))
      ? codePoint(end, true, legacy)
      : undefined;
    for (let point = first; point <= Math.min(rangeEnd ?? first, 0x10ffff); point += 1) {
      if (character.test(String.fromCodePoint(point))) return true;
    }
    if (rangeEnd !== undefined) index += 2;
  }
  return false;
}

function numberLiteral(node) {
  if (ts.isParenthesizedExpression(node)) return numberLiteral(node.expression);
  if (ts.isNumericLiteral(node)) return Number(node.text);
  if (ts.isPrefixUnaryExpression(node) && ts.isNumericLiteral(node.operand)) {
    if (node.operator === ts.SyntaxKind.PlusToken) return Number(node.operand.text);
    if (node.operator === ts.SyntaxKind.MinusToken) return -Number(node.operand.text);
  }
  return undefined;
}

function unwrapParentheses(node) {
  while (ts.isParenthesizedExpression(node)) node = node.expression;
  return node;
}

function namedCallee(expression) {
  const callee = unwrapParentheses(expression);
  if (ts.isIdentifier(callee)) return { name: callee.text, identifier: callee };
  if (ts.isPropertyAccessExpression(callee)) {
    return { name: callee.name.text, receiver: unwrapParentheses(callee.expression) };
  }
  if (ts.isElementAccessExpression(callee) && callee.argumentExpression) {
    const key = unwrapParentheses(callee.argumentExpression);
    if (ts.isStringLiteral(key)) return { name: key.text, receiver: unwrapParentheses(callee.expression) };
  }
  return {};
}

function unshadowedIdentifier(node, name, checker) {
  return ts.isIdentifier(node) && node.text === name && !checker.getSymbolAtLocation(node)?.declarations?.length;
}

function isBuiltinString(node, checker) {
  const { name, receiver, identifier } = namedCallee(node);
  if (name !== 'String') return false;
  if (receiver) return unshadowedIdentifier(receiver, 'globalThis', checker);
  return unshadowedIdentifier(identifier, 'String', checker);
}

function staticCharacterCodeCall(node, checker) {
  const { name: method, receiver, identifier } = namedCallee(node.expression);
  if (method !== 'fromCharCode' && method !== 'fromCodePoint') return undefined;
  if (receiver && !isBuiltinString(receiver, checker)) return undefined;
  if (identifier && checker.getSymbolAtLocation(identifier)) return undefined;
  const points = [];
  for (const argument of node.arguments) {
    const point = numberLiteral(argument);
    if (point === undefined) return undefined;
    points.push(point);
  }
  if (method === 'fromCharCode') return String.fromCharCode(...points);
  if (points.some(point => !Number.isInteger(point) || point < 0 || point > 0x10ffff)) return undefined;
  return String.fromCodePoint(...points);
}

function staticTemplate(node, read, raw = false) {
  const text = segment => raw ? (segment.rawText ?? segment.text) : segment.text;
  if (ts.isNoSubstitutionTemplateLiteral(node)) return text(node);
  let value = text(node.head);
  for (const span of node.templateSpans) {
    const part = read(span.expression);
    if (part === undefined) return undefined;
    value += part + text(span.literal);
  }
  return value;
}

function staticString(node, checker, parents = new Set()) {
  if (!node || parents.has(node)) return undefined;
  const visited = new Set(parents).add(node);
  const read = expression => staticString(expression, checker, visited);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isParenthesizedExpression(node)) return read(node.expression);
  if (ts.isCallExpression(node)) return staticCharacterCodeCall(node, checker);
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = read(node.left);
    const right = read(node.right);
    return left === undefined || right === undefined ? undefined : left + right;
  }
  if (ts.isTemplateExpression(node)) return staticTemplate(node, read);
  if (ts.isTaggedTemplateExpression(node)) {
    const { name, receiver } = namedCallee(node.tag);
    if (name === 'raw' && receiver && isBuiltinString(receiver, checker)) {
      return staticTemplate(node.template, read, true);
    }
  }
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return read(declaration.initializer);
    }
  }
  return undefined;
}

function staticPattern(expression, checker, visited = new Set()) {
  if (!expression || visited.has(expression)) return undefined;
  const node = unwrapParentheses(expression);
  if (ts.isRegularExpressionLiteral(node)) {
    const literal = node.getText();
    const end = literal.lastIndexOf('/');
    return { pattern: literal.slice(1, end), flags: literal.slice(end + 1) };
  }
  if ((ts.isNewExpression(node) || ts.isCallExpression(node)) && namedCallee(node.expression).name === 'RegExp') {
    const pattern = staticString(node.arguments?.[0], checker);
    if (pattern === undefined) return undefined;
    const flags = node.arguments?.[1];
    if (!flags || unshadowedIdentifier(unwrapParentheses(flags), 'undefined', checker)) {
      return { pattern, flags: '' };
    }
    return { pattern, flags: staticString(flags, checker) };
  }
  if (ts.isIdentifier(node)) {
    const declaration = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (declaration && ts.isVariableDeclaration(declaration) && declaration.parent.flags & ts.NodeFlags.Const) {
      return staticPattern(declaration.initializer, checker, new Set(visited).add(expression));
    }
  }
  return undefined;
}

function replacesControls(node, checker) {
  if (!ts.isCallExpression(node)) return false;
  const { name, receiver } = namedCallee(node.expression);
  if (!receiver || (name !== 'replace' && name !== 'replaceAll')) return false;
  const regex = staticPattern(node.arguments[0], checker);
  return regex && !containsGuardedCharacter(regex.pattern, regex.flags) &&
    containsGuardedCharacter(regex.pattern, regex.flags, { property: controlCategory, character: nonLayoutControl });
}

function findViolations(root) {
  const owner = path.join(root, 'hidden-characters.ts');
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
      const regex = ts.isRegularExpressionLiteral(node) || ts.isNewExpression(node) || ts.isCallExpression(node)
        ? staticPattern(node, checker) : undefined;
      if ((regex && containsGuardedCharacter(regex.pattern, regex.flags)) || replacesControls(node, checker)) {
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
      if (guardedCharacter.test(line)) {
        violations.push(path.relative(root, file) + ':' + (index + 1));
      }
    }
  }
  return violations;
}

test('only the hidden character owner defines display patterns under src/', () => {
  assert.deepEqual(findViolations(path.join(__dirname, '..', 'src')), []);
});

test('the inventory reports static guarded patterns and raw characters in non-code files', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-character-inventory-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixtures = [
    ['nested-range', '/[[x]\\u2000-\\u2010]/v', true],
    ['nested-member', '/[[x]--[[\\u200b]]]/v', true],
    ['octal', '/\\255/', true],
    ['octal-range', '/[\\254-\\256]/', true],
    ['char-code', "RegExp(String['fromCharCode'](0x200b), 'u')", true],
    ['code-point', "RegExp(String['fromCodePoint'](0x200b), 'u')", true],
    ['parenthesized', "new (RegExp)('\\u200b', 'u')", true],
    ['property', "new globalThis.RegExp('\\u200b', 'u')", true],
    ['global-string', "new RegExp(globalThis.String.fromCharCode(0x200b), 'u')", true],
    ['raw-template', "RegExp(String.raw`[\\p{Cf}\\p{Zl}\\p{Zp}]`, 'u')", true],
    ['raw-template-parts', "RegExp(globalThis['String']['raw']`[\\p{${'Zl'}}]`, 'u')", true],
    ['undefined-flags', "new RegExp('\\\\255', undefined)", true],
    ['flagless-property', '/\\p{Cf}/', true],
    ['flat-bracket', '/[[x]\\u2000-\\u2010]/', false],
    ['backreference', '/(x)\\1/', false],
    ['control-octal', '/\\011/', false],
    ['raw-literal-backslash', "RegExp(String.raw`\\\\p{Cf}`, 'u')", false],
    ['shadowed-global-string', "(globalThis) => RegExp(globalThis.String.fromCharCode(0x200b), 'u')", false],
    ['shadowed-raw', "(String) => RegExp(String.raw`\\p{Cf}`, 'u')", false],
    ['shadowed-undefined', "(undefined) => RegExp('\\\\255', undefined)", false],
  ];
  for (const [name, expression] of fixtures) {
    fs.writeFileSync(path.join(root, name + '.cjs'), 'const pattern = ' + expression + ';\n');
  }
  fs.writeFileSync(path.join(root, 'examples.txt'), 'The spellings \\p{Cf} and \\u200b describe format characters.\n');
  fs.writeFileSync(path.join(root, 'raw.txt'), 'A raw mark follows.\n' + String.fromCodePoint(0x200b) + '\n');

  const expected = fixtures.filter(([, , reported]) => reported).map(([name]) => name + '.cjs:1');
  expected.push('raw.txt:2');
  assert.deepEqual(findViolations(root).sort(), expected.sort());
});

test('the inventory reports control replacements and accepts refusal and layout patterns', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hidden-control-replacement-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const fixtures = [
    ['preview', "text => text.replace(/[\\u0000-\\u001f\\u007f]/gu, ' ')", true],
    ['reason', "text => text.replace(/[\\x80-\\x9f]+/g, '')", true],
    ['constant', "const pattern = /\\p{Cc}/gu; text.replaceAll((pattern), ' ')", true],
    ['constructor', "text => text['replace'](new RegExp('\\\\p{Control}', 'gu'), '')", true],
    ['nul', "text => text.replace(/\\0/gu, '')", true],
    ['nul-class', "text => text.replace(/[\\0]/gv, '')", true],
    ['control-letter', "text => text.replace(/\\cA/gu, '')", true],
    ['control-digit', "text => text.replace(/[\\c1]/g, '')", true],
    ['control-underscore', "text => text.replace(/[\\c_]/g, '')", true],
    ['control-range', "text => text.replace(/[\\0-\\t]/u, '')", true],
    ['padded-code-point', "text => text.replace(/[\\u{0000001}]/v, '')", true],
    ['legacy-braced-escape', "text => text.replace(/\\u{1}/, '')", false],
    ['legacy-control-identity', "text => text.replace(/\\c1/, '')", false],
    ['legacy-escaped-literal', "text => text.replace(/[" + String.fromCharCode(92, 31) + "]/, '')", true],
    ['legacy-property-identity', "text => text.replace(/\\p{Cc}/, '')", false],
    ['backspace', "text => text.replace(/[\\b]/gu, '')", true],
    ['refusal', 'text => /[\\u0000-\\u001f\\u007f]/u.test(text)', false],
    ['property-refusal', 'text => /\\p{Cc}/u.test(text)', false],
    ['layout', "text => text.replace(/[\\r\\n]+$/u, '')", false],
    ['layout-letter-range', "text => text.replace(/[\\t-\\r]/v, ' ')", false],
    ['layout-range', "text => text.replace(/[\\x09-\\x0d]+/g, ' ')", false],
    ['word-boundary', "text => text.replace(/\\b/gu, '')", false],
  ];
  for (const [name, source] of fixtures) fs.writeFileSync(path.join(root, name + '.cjs'), source);
  const expected = fixtures.filter(([, , reported]) => reported).map(([name]) => name + '.cjs:1');
  assert.deepEqual(findViolations(root).sort(), expected.sort());
});
