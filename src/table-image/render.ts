import { glyphAtlases, glyphFor, hasGlyph, type GlyphAtlas } from './font';
import { encodeIndexedPng } from './png';

const limits = {
  rows: 40,
  columns: 8,
  cellCharacters: 256,
  titleCharacters: 100,
  columnCharacters: 28,
  width: 4096,
  height: 8192,
  pixels: 12_000_000
} as const;

const color = { page: 0, header: 1, body: 2, stripe: 3, ink: 4, divider: 5, headerInk: 6 } as const;

function makePalette(hex: string) {
  const colors = [...Buffer.from(hex, 'hex')];
  const text = (background: number, ink: number) => {
    const firstEdge = colors.length / 3;
    for (const level of [1, 2]) {
      for (let channel = 0; channel < 3; channel += 1) {
        const base = colors[background * 3 + channel];
        const stroke = colors[ink * 3 + channel];
        colors.push(Math.round((base * (3 - level) + stroke * level) / 3));
      }
    }
    return [background, firstEdge, firstEdge + 1, ink];
  };
  const title = text(color.page, color.ink);
  const header = text(color.header, color.headerInk);
  const body = text(color.body, color.ink);
  const stripe = text(color.stripe, color.ink);
  return { bytes: Buffer.from(colors), title, header, body, stripe };
}

const palettes = {
  dark: makePalette('292b30464b572f3137383b43f0f1f4585d69ffffff'),
  light: makePalette('e9edf3253750fffffff3f6fa18263bb3bdcbffffff')
} as const;
type Theme = keyof typeof palettes;

export function parseTheme(value: unknown = 'dark'): Theme {
  if (value === 'dark' || value === 'light') return value;
  throw new Error('--theme must be dark or light');
}

const margin = 12;
const paddingX = 8;
const paddingY = 6;
const advance = glyphAtlases.body.width;
const lineHeight = glyphAtlases.body.height + 4;
const titledHeight = glyphAtlases.title.height + 2 * paddingY;

type Cell = string[];

function characters(value: unknown, label: string, limit: number): Cell {
  if (typeof value !== 'string') throw new Error(`${label} must be text`);
  const chars = [...value];
  if (chars.length > limit) throw new Error(`${label} exceeds ${limit} characters`);
  return chars;
}

function readTable(value: unknown) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('table input must be a JSON object with header and rows');
  }
  const { title, header, rows } = value as Record<string, unknown>;
  if (!Array.isArray(header) || header.length === 0) throw new Error('header must contain at least one column');
  if (header.length > limits.columns) throw new Error(`header exceeds ${limits.columns} columns`);
  if (!Array.isArray(rows)) throw new Error('rows must be an array');
  if (rows.length > limits.rows) throw new Error(`table exceeds ${limits.rows} body rows`);

  const matrix = [header.map((cell, index) => characters(cell, `header column ${index + 1}`, limits.cellCharacters))];
  rows.forEach((row, index) => {
    if (!Array.isArray(row) || row.length !== header.length) {
      throw new Error(`row ${index + 1} must have ${header.length} cells`);
    }
    matrix.push(row.map((cell, column) => characters(cell, `row ${index + 1} column ${column + 1}`, limits.cellCharacters)));
  });
  return { title: title === undefined ? [] : characters(title, 'title', limits.titleCharacters), matrix };
}

function wrap(cell: Cell, width: number): Cell[] {
  if (cell.length <= width) return [cell];
  const lines: Cell[] = [];
  for (let offset = 0; offset < cell.length;) {
    const end = offset + width;
    const space = end < cell.length ? cell.lastIndexOf(' ', end) : -1;
    if (space > offset) {
      lines.push(cell.slice(offset, space));
      offset = space + 1;
    } else {
      lines.push(cell.slice(offset, end));
      offset = end;
    }
  }
  return lines;
}

export function assertPictureSize(width: number, height: number): void {
  if (width > limits.width) throw new Error(`PNG width exceeds ${limits.width} pixels`);
  if (height > limits.height) throw new Error(`PNG height exceeds ${limits.height} pixels`);
  if (width * height > limits.pixels) {
    throw new Error(`PNG area exceeds ${limits.pixels.toLocaleString('en-US')} pixels`);
  }
}

export function renderTable(value: unknown, theme: Theme) {
  const { title, matrix } = readTable(value);
  const columnChars = matrix[0].map((_, column) =>
    Math.min(limits.columnCharacters, Math.max(1, ...matrix.map(row => row[column].length))));
  const columnWidths = columnChars.map(chars => chars * advance + 2 * paddingX);
  const tableWidth = columnWidths.reduce((sum, column) => sum + column, 0);
  const width = 2 * margin + Math.max(tableWidth, title.length * glyphAtlases.title.width);
  const lines = matrix.map(row => row.map((cell, column) => wrap(cell, columnChars[column])));
  const rowHeights = lines.map(row => 2 * paddingY + lineHeight * Math.max(...row.map(cell => cell.length)));
  const titleHeight = title.length ? titledHeight : 0;
  const height = 2 * margin + titleHeight + rowHeights.reduce((sum, row) => sum + row, 0);
  assertPictureSize(width, height);

  const stride = width + 1;
  const scanlines = Buffer.alloc(stride * height, color.page);
  const palette = palettes[theme];
  const rect = (x: number, y: number, w: number, h: number, ink: number) => {
    for (let row = y; row < y + h; row += 1) {
      const start = row * stride + 1 + x;
      scanlines.fill(ink, start, start + w);
    }
  };
  const draw = (line: Cell, x: number, y: number, atlas: GlyphAtlas, ink: number[]) => {
    line.forEach((char, col) => {
      const glyph = glyphFor(char, atlas);
      for (let row = 0; row < atlas.height; row += 1) {
        const start = (y + row) * stride + 1 + x + col * atlas.width;
        for (let column = 0; column < atlas.width; column += 1) {
          const pixel = row * atlas.width + column;
          const coverage = (glyph[pixel >> 2] >> (6 - 2 * (pixel % 4))) & 3;
          if (coverage) scanlines[start + column] = ink[coverage];
        }
      }
    });
  };

  draw(title, margin, margin, glyphAtlases.title, palette.title);
  let y = margin + titleHeight;
  lines.forEach((row, rowIndex) => {
    const rowHeight = rowHeights[rowIndex];
    const isHeader = rowIndex === 0;
    const bodyInk = rowIndex % 2 ? palette.body : palette.stripe;
    const ink = isHeader ? palette.header : bodyInk;
    const atlas = isHeader ? glyphAtlases.header : glyphAtlases.body;
    rect(margin, y, tableWidth, rowHeight, ink[0]);
    let x = margin;
    row.forEach((cell, column) => {
      rect(x, y, 1, rowHeight, color.divider);
      cell.forEach((line, index) => draw(line, x + paddingX, y + paddingY + index * lineHeight, atlas, ink));
      x += columnWidths[column];
    });
    rect(x - 1, y, 1, rowHeight, color.divider);
    y += rowHeight;
  });

  const unsupportedCharacters = [title, ...matrix.flat()].reduce((count, cell) =>
    count + cell.filter(char => !hasGlyph(char)).length, 0);
  return { bytes: encodeIndexedPng(width, height, palette.bytes, scanlines), width, height, unsupportedCharacters };
}
