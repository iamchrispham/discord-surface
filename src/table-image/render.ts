import { glyphFor, hasGlyph } from './font';
import { encodeIndexedPng } from './png';

const limits = {
  rows: 40,
  columns: 8,
  cellCharacters: 256,
  titleCharacters: 100,
  columnCharacters: 28,
  width: 2048,
  height: 3072,
  pixels: 3_000_000
} as const;

const color = { page: 0, header: 1, white: 2, stripe: 3, ink: 4, divider: 5 } as const;
const palette = Buffer.from('e9edf317283efffffff3f6fa18263bc2ccd9', 'hex');
const margin = 12;
const paddingX = 8;
const paddingY = 6;
const bodyScale = 2;
const titleScale = 3;
const advance = 6 * bodyScale;
const lineHeight = 9 * bodyScale;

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

function assertPictureSize(width: number, height: number): void {
  if (width > limits.width) throw new Error('PNG width exceeds 2048 pixels');
  if (height > limits.height) throw new Error('PNG height exceeds 3072 pixels');
  if (width * height > limits.pixels) throw new Error('PNG area exceeds 3,000,000 pixels');
}

export function renderTable(value: unknown) {
  const { title, matrix } = readTable(value);
  const columnChars = matrix[0].map((_, column) =>
    Math.min(limits.columnCharacters, Math.max(1, ...matrix.map(row => row[column].length))));
  const columnWidths = columnChars.map(chars => chars * advance + 2 * paddingX);
  const tableWidth = columnWidths.reduce((sum, column) => sum + column, 0);
  const width = 2 * margin + Math.max(tableWidth, title.length * titleScale * 6);
  const lines = matrix.map(row => row.map((cell, column) => wrap(cell, columnChars[column])));
  const rowHeights = lines.map(row => 2 * paddingY + lineHeight * Math.max(...row.map(cell => cell.length)));
  const titleHeight = title.length ? 9 * titleScale + paddingY : 0;
  const height = 2 * margin + titleHeight + rowHeights.reduce((sum, row) => sum + row, 0);
  assertPictureSize(width, height);

  const stride = width + 1;
  const scanlines = Buffer.alloc(stride * height, color.page);
  const rect = (x: number, y: number, w: number, h: number, ink: number) => {
    for (let row = y; row < y + h; row += 1) {
      const start = row * stride + 1 + x;
      scanlines.fill(ink, start, start + w);
    }
  };
  const draw = (line: Cell, x: number, y: number, scale: number, ink: number) => {
    line.forEach((char, col) => {
      const glyph = glyphFor(char);
      for (let row = 0; row < glyph.length; row += 1) {
        const bits = parseInt(glyph[row], 32);
        for (let i = 0; i < 5; i += 1) {
          if (bits & (16 >> i)) rect(x + (col * 6 + i) * scale, y + row * scale, scale, scale, ink);
        }
      }
    });
  };

  draw(title, margin, margin, titleScale, color.ink);
  let y = margin + titleHeight;
  lines.forEach((row, rowIndex) => {
    const rowHeight = rowHeights[rowIndex];
    const isHeader = rowIndex === 0;
    const background = isHeader ? color.header : (rowIndex % 2 ? color.white : color.stripe);
    const ink = isHeader ? color.white : color.ink;
    rect(margin, y, tableWidth, rowHeight, background);
    let x = margin;
    row.forEach((cell, column) => {
      rect(x, y, 1, rowHeight, color.divider);
      cell.forEach((line, index) => draw(line, x + paddingX, y + paddingY + index * lineHeight, bodyScale, ink));
      x += columnWidths[column];
    });
    rect(x - 1, y, 1, rowHeight, color.divider);
    y += rowHeight;
  });

  const unsupportedCharacters = [title, ...matrix.flat()].reduce((count, cell) =>
    count + cell.filter(char => !hasGlyph(char)).length, 0);
  return { bytes: encodeIndexedPng(width, height, palette, scanlines), width, height, unsupportedCharacters };
}
