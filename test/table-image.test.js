const assert = require('node:assert/strict');
const { spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { inflateSync } = require('node:zlib');
const { EventEmitter } = require('node:events');
const { Client } = require('@modelcontextprotocol/sdk/client/index.js');
const { InMemoryTransport } = require('@modelcontextprotocol/sdk/inMemory.js');
const { createDefaultMcp } = require('../src/claude-channel');
const { parseArgs } = require('../src/cli');
const { runDirectPost } = require('../src/direct-post');
const { fixture: postFixture, multipartRecorder } = require('./direct-post-fixture');
const { fixture: replyFixture, DiscordGateway, submitted } = require('./native-reply-file-fixture');

const root = path.resolve(__dirname, '..');
const cli = path.join(root, 'src', 'cli.js');
const banner = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'table-image-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const input = path.join(dir, 'table.json');
  return {
    input,
    output: path.join(dir, 'table.png'),
    render(table, output = path.join(dir, 'table.png'), ...options) {
      fs.writeFileSync(input, JSON.stringify(table));
      return run('table-image', '--input-file', input, '--output-file', output, ...options);
    }
  };
}

function run(...args) {
  return runNode(cliArguments(...args));
}

function runNode(args) {
  const child = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 8000 });
  assert.ifError(child.error);
  return child;
}

function cliArguments(...args) {
  return ['--permission', '--allow-fs-read=*', '--allow-fs-write=*', cli, ...args];
}

function image(result, file) {
  assert.equal(result.status, 0, result.stderr);
  const bytes = fs.readFileSync(file);
  assert.deepEqual(bytes.subarray(0, 8), banner);
  const chunks = new Map();
  for (let offset = 8; offset < bytes.length;) {
    const length = bytes.readUInt32BE(offset);
    const type = bytes.toString('ascii', offset + 4, offset + 8);
    chunks.set(type, bytes.subarray(offset + 8, offset + 8 + length));
    offset += length + 12;
  }
  assert.deepEqual([...chunks.keys()], ['IHDR', 'PLTE', 'IDAT', 'IEND']);
  const width = chunks.get('IHDR').readUInt32BE(0);
  const height = chunks.get('IHDR').readUInt32BE(4);
  assert.deepEqual([...chunks.get('IHDR').subarray(8)], [8, 3, 0, 0, 0]);
  const scanlines = inflateSync(chunks.get('IDAT'));
  assert.equal(scanlines.length, (width + 1) * height);
  const pixel = (x, y) => scanlines[y * (width + 1) + 1 + x];
  const rgb = (x, y) => {
    const offset = 3 * pixel(x, y);
    return [...chunks.get('PLTE').subarray(offset, offset + 3)];
  };
  return { bytes, width, height, result: JSON.parse(result.stdout), scanlines, pixel, rgb };
}

test('the published command has help and writes a titled, aligned PNG to the named path', t => {
  const f = fixture(t);
  assert.match(run('table-image', '--help').stdout, /table-image --input-file .* --output-file/);
  const withTitle = image(f.render({ title: 'Sprint', header: ['Item', 'State'], rows: [['One', 'Ready'], ['Two', 'Open']] }), f.output);
  const next = f.output + '.untitled.png';
  const untitled = image(f.render({ header: ['Item', 'State'], rows: [['One', 'Ready'], ['Two', 'Open']] }, next), next);
  assert.equal(withTitle.result.outputFile, fs.realpathSync.native(f.output));
  assert.equal(withTitle.width, untitled.width);
  assert.ok(withTitle.height > untitled.height, 'the title adds a distinct row');
  assert.equal(untitled.pixel(0, 0), untitled.pixel(0, untitled.height - 1));
  const darkColumns = y => Array.from({ length: untitled.width }, (_, x) => untitled.pixel(x, y))
    .map((color, x, row) => color !== row[x - 1] ? x : -1).filter(x => x >= 0);
  assert.deepEqual(darkColumns(13), darkColumns(61), 'column dividers align through the header and body');
  assert.equal(withTitle.result.unsupportedCharacters, 0);
  assert.equal(Object.hasOwn(withTitle.result, 'cleanupWarning'), false);
});

function luminance(rgb) {
  const [red, green, blue] = rgb.map(byte => {
    const level = byte / 255;
    return level <= 0.04045 ? level / 12.92 : ((level + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
}

test('dark is the default, light is opt-in, and both palettes contrast at every text role', t => {
  const f = fixture(t);
  const table = { title: 'I', header: ['I'], rows: [['I'], ['I']] };
  const dark = image(f.render(table), f.output);
  const explicitDark = f.output + '.dark.png';
  assert.deepEqual(image(f.render(table, explicitDark, '--theme', 'dark'), explicitDark).bytes, dark.bytes);
  const lightPath = f.output + '.light.png';
  const light = image(f.render(table, lightPath, '--theme', 'light'), lightPath);
  const repeat = f.output + '.repeat.png';
  assert.deepEqual(image(f.render(table, repeat, '--theme=light'), repeat).bytes, light.bytes);
  assert.ok(luminance(dark.rgb(0, 0)) < 0.08, 'the default page is dark');
  assert.ok(luminance(light.rgb(0, 0)) > 0.75, 'the opt-in page is light');
  assert.deepEqual(light.scanlines, dark.scanlines, 'the theme only changes the palette');

  for (const [theme, png] of [['dark', dark], ['light', light]]) {
    const backgrounds = [png.rgb(18, 73), png.rgb(18, 121), png.rgb(18, 169)];
    assert.equal(new Set(backgrounds.map(rgb => rgb.join(','))).size, 3, `${theme} header and bands are distinct`);
    const roles = [
      ['title', 12, 12, 24, 48, png.rgb(0, 0)],
      ['header', 20, 78, 16, 32, backgrounds[0]],
      ['first body band', 20, 126, 16, 32, backgrounds[1]],
      ['second body band', 20, 174, 16, 32, backgrounds[2]],
    ];
    for (const [role, x, y, width, height, background] of roles) {
      const contrasts = Array.from({ length: width * height }, (_, index) => {
        const ink = png.rgb(x + index % width, y + Math.floor(index / width));
        const [lower, higher] = [luminance(ink), luminance(background)].sort((a, b) => a - b);
        return (higher + 0.05) / (lower + 0.05);
      });
      const contrast = Math.max(...contrasts);
      assert.ok(contrast >= 4.5, `${theme} ${role} contrast: expected at least 4.5, got ${contrast.toFixed(2)}`);
    }
  }
});

test('invalid and missing theme values name the choices and write nothing', t => {
  const f = fixture(t);
  const table = { header: ['Item'], rows: [] };
  for (const options of [['--theme', 'dusk'], ['--theme'], ['--theme=']]) {
    const result = f.render(table, f.output, ...options);
    assert.equal(result.status, 1, result.stdout);
    assert.match(result.stderr, /--theme must be dark or light/);
    assert.deepEqual(fs.readdirSync(path.dirname(f.output)), ['table.json']);
  }
});

const glyphSource = path.join(root, 'src/table-image/jetbrains-mono/glyphs.ts');
const ascii = Array.from({ length: 95 }, (_, index) => String.fromCharCode(index + 32)).join('');

function glyphMasks({ width, height, coverage }) {
  const pixels = width * height;
  assert.equal(coverage.length, ascii.length * pixels / 4);
  return new Map([...ascii].map((char, glyphIndex) => [char, Array.from({ length: pixels }, (_, index) => {
    const offset = glyphIndex * pixels + index;
    return (coverage[offset >> 2] >> (6 - 2 * (offset % 4))) & 3;
  })]));
}

test('the committed JetBrains Mono data has the pinned SHA-256', () => {
  const digest = createHash('sha256').update(fs.readFileSync(glyphSource)).digest('hex');
  assert.equal(digest, 'c6164649e20aa4b213ac935f39a4fc898c447230e8742edc572731cfe78d8da8');
});

test('each JetBrains Mono atlas covers printable ASCII with distinct antialiased glyphs', () => {
  const { glyphAtlases } = require('../dist/table-image/jetbrains-mono/glyphs');
  assert.deepEqual(Object.keys(glyphAtlases), ['body', 'header', 'title']);
  for (const [role, atlas] of Object.entries(glyphAtlases)) {
    const glyphs = glyphMasks(atlas);
    assert.equal(new Set([...glyphs.values()].map(mask => mask.join(''))).size, 95, role);
    for (const [char, mask] of glyphs) {
      assert.equal(mask.some(Boolean), char !== ' ', `${role} ${JSON.stringify(char)} ink`);
      if (char !== ' ') assert.ok(mask.includes(3), `${role} ${char} has a full stroke`);
    }
    assert.ok([...glyphs.values()].some(mask => mask.includes(1) && mask.includes(2)), `${role} antialiasing`);
  }
});

test('JetBrains Mono descenders and confusable pairs are distinct in each size and weight', () => {
  const { glyphAtlases } = require('../dist/table-image/jetbrains-mono/glyphs');
  for (const [role, atlas] of Object.entries(glyphAtlases)) {
    const glyphs = glyphMasks(atlas);
    const lastRow = char => Math.floor(glyphs.get(char).findLastIndex(Boolean) / atlas.width);
    for (const char of 'Hx') assert.equal(lastRow(char), atlas.baseline - 1, `${role} ${char} baseline`);
    for (const char of 'gjpqy') assert.ok(lastRow(char) >= atlas.baseline, `${role} ${char} descender`);
    for (const [a, b] of ['Il', '1l', '0O', '!|', 'hn', 'mn']) {
      const difference = glyphs.get(a).filter((pixel, index) => (pixel >= 2) !== (glyphs.get(b)[index] >= 2)).length;
      assert.ok(difference >= 4, `${role} ${a}/${b} should differ by at least 4 stroke pixels, got ${difference}`);
    }
  }
});

test('the CLI paints each JetBrains Mono atlas at its final size and blends coverage into each band', t => {
  const f = fixture(t);
  const table = { title: 'Ig', header: ['Ig'], rows: [['Ig'], ['Ig']] };
  const png = image(f.render(table), f.output);
  assert.equal(png.result.unsupportedCharacters, 0);
  const { glyphAtlases } = require('../dist/table-image/jetbrains-mono/glyphs');
  const roles = [
    ['title', 12, 12, png.rgb(0, 0), [240, 241, 244]],
    ['header', 20, 78, png.rgb(18, 73), [255, 255, 255]],
    ['body', 20, 126, png.rgb(18, 121), [240, 241, 244]],
    ['body', 20, 174, png.rgb(18, 169), [240, 241, 244]],
  ];
  for (const [role, x, y, background, ink] of roles) {
    const atlas = glyphAtlases[role];
    const glyphs = glyphMasks(atlas);
    for (const [column, char] of [...'Ig'].entries()) {
      const mask = glyphs.get(char);
      const expected = mask.map(level => background.map((channel, i) => Math.round((channel * (3 - level) + ink[i] * level) / 3)));
      const actual = mask.map((_, i) => png.rgb(x + column * atlas.width + i % atlas.width, y + Math.floor(i / atlas.width)));
      assert.deepEqual(actual, expected, `${role} ${char} at ${x},${y}`);
    }
  }
});

test('a partial PNG write leaves no output or staging and permits a retry', t => {
  const f = fixture(t);
  const directory = path.dirname(f.output);
  const sample = path.join(root, 'docs/examples/table-image-664.json');
  const args = ['table-image', '--input-file', sample, '--output-file', f.output];
  const limited = spawnSync('/bin/sh', ['-c', 'trap "" XFSZ; ulimit -f 1 && exec "$@"',
    'table-image-file-limit', process.execPath, ...cliArguments(...args)], { encoding: 'utf8', timeout: 8000 });
  assert.ifError(limited.error);
  assert.equal(limited.status, 1, limited.stderr);
  assert.match(limited.stderr, /EFBIG/);
  assert.equal(fs.existsSync(f.output), false, 'a partial PNG reached the output path');
  assert.deepEqual(fs.readdirSync(directory), [], 'the failed render left staging behind');
  const retried = image(run(...args), f.output);
  assert.ok(retried.bytes.length > 1024, 'the complete PNG exceeds the limit used above');
  assert.equal(retried.result.bytes, retried.bytes.length);
  assert.deepEqual(fs.readdirSync(directory), ['table.png']);
});

test('a published PNG succeeds with a warning when private staging cleanup fails', t => {
  const f = fixture(t);
  const directory = fs.realpathSync.native(path.dirname(f.output));
  const preload = path.join(directory, 'deny-staging-cleanup.cjs');
  fs.writeFileSync(preload, `
const fs = require('node:fs');
const makeStaging = fs.mkdtempDisposableSync;
fs.mkdtempDisposableSync = function (prefix, ...args) {
  const staging = makeStaging(prefix, ...args);
  if (prefix === ${JSON.stringify(path.join(directory, '.table-image-'))}) {
    staging.remove = () => { throw new Error('EPERM: injected staging cleanup denial'); };
  }
  return staging;
};
`);
  fs.writeFileSync(f.input, JSON.stringify({ header: ['Item'], rows: [['Ready']] }));
  const args = ['--require', preload, ...cliArguments('table-image', '--input-file', f.input, '--output-file', f.output)];
  const result = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 8000 });
  assert.ifError(result.error);
  const published = image(result, f.output);
  const staging = fs.readdirSync(directory).filter(name => name.startsWith('.table-image-'));
  assert.equal(staging.length, 1);
  const stagingPath = path.join(directory, staging[0]);
  assert.equal(published.result.outputFile, fs.realpathSync.native(f.output));
  assert.ok(published.result.cleanupWarning.includes(stagingPath));
  assert.match(published.result.cleanupWarning, /EPERM: injected staging cleanup denial/);
  assert.deepEqual(fs.readFileSync(path.join(stagingPath, 'image.png')), published.bytes);

  const occupied = spawnSync(process.execPath, args, { encoding: 'utf8', timeout: 8000 });
  assert.ifError(occupied.error);
  assert.equal(occupied.status, 1);
  assert.match(occupied.stderr, /EEXIST/);
  assert.deepEqual(fs.readFileSync(f.output), published.bytes);
});

test('output parent traversal follows the OS through a symlink', t => {
  const f = fixture(t);
  const directory = path.dirname(f.output);
  const target = path.join(directory, 'other', 'child');
  fs.mkdirSync(target, { recursive: true });
  fs.symlinkSync(target, path.join(directory, 'linked-folder'));
  const supplied = `${directory}/linked-folder/../table.png`;
  const result = f.render({ header: ['Item'], rows: [] }, supplied);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(fs.existsSync(supplied), true, 'the OS-resolved output is missing');
  assert.equal(fs.existsSync(f.output), false, 'the lexical parent received the PNG');
  const returned = JSON.parse(result.stdout).outputFile;
  assert.ok(path.isAbsolute(returned));
  assert.equal(fs.realpathSync.native(returned), fs.realpathSync.native(supplied));
  image(result, returned);
});

test('an output path ending in a slash is refused', t => {
  const f = fixture(t);
  const result = f.render({ header: ['Item'], rows: [] }, `${f.output}/`);
  assert.equal(result.status, 1, result.stderr);
  assert.equal(fs.existsSync(f.output), false);
  assert.deepEqual(fs.readdirSync(path.dirname(f.output)), ['table.json']);
});

test('the wider-table guidance runs from a prefix install without its bin on PATH', async t => {
  const f = fixture(t);
  const cwd = path.dirname(f.input);
  const installed = path.join(cwd, "local prefix's tools", 'node_modules', 'discord-surface');
  for (const directory of ['src', 'dist']) {
    fs.cpSync(path.join(root, directory), path.join(installed, directory), { recursive: true });
  }
  fs.symlinkSync(path.join(root, 'node_modules'), path.join(installed, 'node_modules'));
  const installedMcp = require(path.join(installed, 'src', 'claude-channel.js'));
  const server = installedMcp.createDefaultMcp({ nativeId: 'fixture', state: {} });
  const caller = new Client({ name: 'installed-table-fixture', version: '1.0.0' });
  const [callerTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await caller.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), caller.connect(callerTransport)]);
  const instructions = caller.getInstructions();
  const argvLine = instructions.split('\n').find(line => line.startsWith('["') && line.includes('"table-image"'));
  const argv = argvLine ? JSON.parse(argvLine) :
    instructions.match(/run (discord-surface table-image .*?) with a UTF-8/)?.[1].split(' ');
  assert.ok(argv, 'channel instructions must give a runnable command');
  const [program, ...args] = argv.map(arg => ({ 'INPUT.json': f.input, 'OUTPUT.png': f.output })[arg] ?? arg);
  fs.writeFileSync(f.input, JSON.stringify({ header: ['Item'], rows: [['Installed']] }));
  const permissions = program === process.execPath ? ['--permission', '--allow-fs-read=*', '--allow-fs-write=*'] : [];
  const result = spawnSync(program, [...permissions, ...args],
    { cwd, env: { PATH: cwd }, encoding: 'utf8', timeout: 8000 });
  assert.ifError(result.error);
  image(result, f.output);
  assert.equal(program, process.execPath);
  assert.equal(args[0], fs.realpathSync.native(path.join(installed, 'src', 'cli.js')));
});

test('wraps long cells, paints the last line and produces identical PNG bytes offline', t => {
  const f = fixture(t);
  const table = { header: ['Note', 'State'], rows: [['A'.repeat(28) + 'Z', 'Ready']] };
  const first = image(f.render(table), f.output);
  const next = f.output + '.again.png';
  const second = image(f.render(table, next), next);
  assert.deepEqual(first.bytes, second.bytes);
  const end = f.output + '.end.png';
  const alternate = image(f.render({ ...table, rows: [['A'.repeat(28) + 'Q', 'Ready']] }, end), end);
  assert.equal(first.height, alternate.height);
  assert.notDeepEqual(first.scanlines, alternate.scanlines, 'last glyph survives wrapping');
  const shortPath = f.output + '.short.png';
  const short = image(f.render({ ...table, rows: [['A'.repeat(28), 'Ready']] }, shortPath), shortPath);
  assert.equal(first.height - short.height, 36, 'wrap adds one text line inside the row');
});

test('input limits name the offending dimension and leave no output', async t => {
  const cases = [
    ['rows', { header: ['A'], rows: Array.from({ length: 41 }, () => ['x']) }, /40 body rows/],
    ['columns', { header: Array(9).fill('A'), rows: [] }, /8 columns/],
    ['cell', { header: ['A'], rows: [['x'.repeat(257)]] }, /256 characters/],
    ['title', { title: 'x'.repeat(101), header: ['A'], rows: [] }, /100 characters/]
  ];
  for (const [name, table, expected] of cases) await t.test(name, sub => {
    const f = fixture(sub);
    const result = f.render(table);
    assert.equal(result.status, 1, result.stderr);
    assert.match(result.stderr, expected);
    assert.equal(fs.existsSync(f.output), false);
  });
});

test('60 text cells clear 960 pixels', t => {
  const f = fixture(t);
  const wide = ['A', 'B', 'C'].map(char => char.repeat(20));
  assert.ok(image(f.render({ header: wide, rows: [] }), f.output).width >= 960);
});

function assertRefusedPicture(f, render, message) {
  const directory = path.dirname(f.output);
  const before = fs.readdirSync(directory);
  const refused = render(f.output);
  assert.equal(refused.status, 1, refused.stdout);
  assert.equal(refused.stdout, '');
  assert.ok(refused.stderr.includes(message), refused.stderr);
  assert.deepEqual(fs.readdirSync(directory), before);
  assert.equal(fs.existsSync(f.output), false);

  fs.writeFileSync(f.output, 'keep this file');
  const occupied = render(f.output);
  assert.equal(occupied.status, 1, occupied.stdout);
  assert.ok(occupied.stderr.includes(message), occupied.stderr);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'keep this file');
  assert.deepEqual(fs.readdirSync(directory).sort(), [...before, path.basename(f.output)].sort());
}

test('PNG width ceiling accepts the boundary and refuses a wider picture before publication', t => {
  const f = fixture(t);
  const wide = { header: Array(8).fill('W'.repeat(28)), rows: [] };
  const natural = f.output + '.natural.png';
  assert.equal(image(f.render(wide, natural), natural).width, 3736);

  // Wider test cells reach the guard through the CLI despite the shipping layout's 3,736-pixel maximum.
  const preload = path.join(path.dirname(f.output), 'wide-font.cjs');
  const font = require.resolve('../dist/table-image/font');
  fs.writeFileSync(preload, `require(${JSON.stringify(font)}).glyphAtlases.body.width = 22;`);
  function render(lastColumn, output) {
    const header = [...Array(6).fill('W'.repeat(28)), 'W'.repeat(lastColumn)];
    fs.writeFileSync(f.input, JSON.stringify({ header, rows: [] }));
    return runNode(['--require', preload, ...cliArguments('table-image', '--input-file', f.input, '--output-file', output)]);
  }

  const boundary = f.output + '.boundary.png';
  assert.equal(image(render(12, boundary), boundary).width, 4096);
  assertRefusedPicture(f, output => render(13, output), 'PNG width exceeds 4096 pixels');
});

function rowsWithWraps(header, ...groups) {
  const [first, ...rest] = header;
  return groups.flatMap(([count, lines]) => Array.from({ length: count }, () => [first.repeat(lines), ...rest]));
}

test('PNG height ceiling accepts the last reachable height and refuses the next before publication', t => {
  const f = fixture(t);
  const header = ['H'.repeat(28)];
  const boundary = f.output + '.boundary.png';
  const accepted = { header, rows: rowsWithWraps(header, [12, 6], [28, 5]) };
  assert.equal(image(f.render(accepted, boundary), boundary).height, 8184);

  const refused = { header, rows: rowsWithWraps(header, [23, 6], [15, 5]) };
  assertRefusedPicture(f, output => f.render(refused, output), 'PNG height exceeds 8192 pixels');
});

test('PNG area ceiling accepts a near-limit picture and refuses a larger one before publication', t => {
  const f = fixture(t);
  const header = [...Array(4).fill('A'.repeat(28)), 'B'.repeat(6)];
  const boundary = f.output + '.boundary.png';
  const accepted = { header, rows: rowsWithWraps(header, [7, 9], [12, 8]) };
  const png = image(f.render(accepted, boundary), boundary);
  assert.deepEqual([png.width, png.height], [1992, 6024]);

  const refused = { header, rows: rowsWithWraps(header, [19, 8], [1, 7]) };
  assertRefusedPicture(f, output => f.render(refused, output), 'PNG area exceeds 12,000,000 pixels');
});

test('picture size check accepts each exact ceiling and refuses one past it', () => {
  const { assertPictureSize } = require('../dist/table-image/render');
  assert.doesNotThrow(() => assertPictureSize(4096, 48));
  assert.doesNotThrow(() => assertPictureSize(48, 8192));
  assert.doesNotThrow(() => assertPictureSize(3000, 4000));
  assert.throws(() => assertPictureSize(4097, 48), /PNG width exceeds 4096 pixels/);
  assert.throws(() => assertPictureSize(48, 8193), /PNG height exceeds 8192 pixels/);
  assert.throws(() => assertPictureSize(2557, 4693), /PNG area exceeds 12,000,000 pixels/);
});

test('a malformed or oversized input and an occupied output are refused without changing files', t => {
  const f = fixture(t);
  fs.writeFileSync(f.input, ' '.repeat(512 * 1024 + 1));
  const oversized = run('table-image', '--input-file', f.input, '--output-file', f.output);
  assert.match(oversized.stderr, /512 KiB/);
  assert.equal(fs.existsSync(f.output), false);
  assert.match(f.render({ header: ['A', 'B'], rows: [['short']] }).stderr, /row 1.*2 cells/i);
  assert.equal(fs.existsSync(f.output), false);
  fs.writeFileSync(f.output, 'keep this file');
  const occupied = f.render({ header: ['A'], rows: [] });
  assert.equal(occupied.status, 1);
  assert.equal(fs.readFileSync(f.output, 'utf8'), 'keep this file');
  assert.deepEqual(fs.readdirSync(path.dirname(f.output)).sort(), ['table.json', 'table.png']);
});

test('table-image refuses FIFO input and output paths without waiting for a writer', t => {
  const f = fixture(t);
  const inputFifo = f.input + '.fifo';
  const outputFifo = f.output + '.fifo';
  const created = spawnSync('mkfifo', [inputFifo, outputFifo], { encoding: 'utf8', timeout: 5000 });
  assert.ifError(created.error);
  assert.equal(created.status, 0, created.stderr);

  const input = run('table-image', '--input-file', inputFifo, '--output-file', f.output);
  assert.equal(input.status, 1, input.stderr);
  assert.match(input.stderr, /input file must be a regular file/);
  assert.equal(fs.existsSync(f.output), false);

  const output = f.render({ header: ['Queue'], rows: [] }, outputFifo);
  assert.equal(output.status, 1, output.stderr);
  assert.match(output.stderr, /EEXIST/);
  assert.ok(fs.lstatSync(outputFifo).isFIFO());
});

test('mentions, URLs and markup remain pixels, with one counted placeholder per unsupported character', t => {
  const f = fixture(t);
  const text = '<@123> https://x.test **bold**';
  const unsafe = image(f.render({ header: ['Literal'], rows: [[text], ['é🙂\u001b\n']] }), f.output);
  assert.equal(unsafe.result.unsupportedCharacters, 4);
  assert.equal(unsafe.bytes.includes(Buffer.from(text)), false);
  const output = f.output + '.replacement.png';
  const placeholder = image(f.render({ header: ['Literal'], rows: [[text], ['□□□□']] }, output), output);
  assert.deepEqual(unsafe.bytes, placeholder.bytes);
  const benign = f.output + '.benign.png';
  const blank = image(f.render({ header: ['Literal'], rows: [[text], ['    ']] }, benign), benign);
  assert.notDeepEqual(unsafe.scanlines, blank.scanlines, 'placeholder has visible ink');
});

test('existing post and reply file options carry the same generated PNG next to the caption', async t => {
  const f = fixture(t);
  const png = image(f.render({ header: ['Queue'], rows: [['Support']] }), f.output);
  const caption = 'Support has the most items ready.';
  const captionFile = path.join(path.dirname(f.output), 'caption.txt');
  fs.writeFileSync(captionFile, caption);

  const post = postFixture(t);
  const recorder = multipartRecorder();
  const { args } = parseArgs(['post', '--text-file', captionFile, '--attachment-file', f.output, '--dedupe-key', 'table']);
  const request = await runDirectPost({ state: post.state, token: 'fixture', nativeId: post.nativeId, generation: 1,
    textFile: args['text-file'], attachmentFile: args['attachment-file'], dedupeKey: args['dedupe-key'],
    fetchImpl: recorder.fetchImpl });
  assert.equal(request.status, 'sent');
  const postParts = new Map(recorder.calls[0]);
  assert.equal(JSON.parse(postParts.get('payload_json')).content, caption);
  assert.deepEqual(postParts.get('files[0]')?.bytes, png.bytes, 'post preserves the attached PNG');

  const reply = replyFixture(t, 'claude');
  const messageId = '621001';
  submitted(reply, messageId);
  const server = createDefaultMcp({ nativeId: reply.nativeId, state: reply.state });
  const caller = new Client({ name: 'table-image-fixture', version: '1.0.0' });
  const [callerTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(async () => {
    await caller.close();
    await server.close();
  });
  await Promise.all([server.connect(serverTransport), caller.connect(callerTransport)]);
  await caller.callTool({ name: 'reply', arguments: { messageId, generation: 1, text: caption, files: [f.output] } });
  reply.state.beginReply(messageId);
  const client = new EventEmitter();
  client.user = { id: 'bot' };
  const gateway = new DiscordGateway({ state: reply.state, client });
  const part = reply.state.listReplyParts(messageId)[0];
  const calls = [];
  await gateway.sendReply({ id: messageId, channel: { id: 'channel', send: async payload => {
    calls.push(payload);
    return { id: 'posted' };
  } } }, { id: messageId, replyText: part.content, replyNonce: part.nonce, replyPart: part });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].content, caption);
  assert.deepEqual(calls[0].files?.[0]?.attachment, png.bytes, 'reply preserves the attached PNG');
});

test('the runtime reference gives the runnable file command, themes, limits and both attachment examples', () => {
  const docs = fs.readFileSync(path.join(root, 'docs', 'runtime-reference.md'), 'utf8');
  const section = docs.split('### Table images\n')[1]?.split('\n### ')[0] ?? '';
  assert.match(section, /node src\/cli\.js table-image --input-file table.json --output-file table.png/);
  assert.match(section, /--theme light/);
  assert.match(section, /--theme dark/);
  assert.match(section, /"header".*"rows"/s);
  for (const limit of ['40', '8', '256', '100', '512 KiB', '4,096', '8,192', '12,000,000']) {
    assert.ok(section.includes(limit), limit);
  }
  assert.match(section, /--attachment-file [^\n]*table\.png/);
  assert.match(section, /"files": \["[^"]*table\.png"\]/);
});

test('both committed example PNGs reproduce from the documented JSON with the CLI', t => {
  const f = fixture(t);
  const base = path.join(root, 'docs/examples/table-image-664');
  for (const [theme, example] of [['dark', base + '.png'], ['light', base + '-light.png']]) {
    const output = f.output + `.${theme}.png`;
    const result = run('table-image', '--input-file', base + '.json', '--output-file', output, '--theme', theme);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(fs.readFileSync(output).equals(fs.readFileSync(example)), `${theme} example bytes differ`);
  }
});
