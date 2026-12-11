import { fontCell, glyphFor, hasGlyph } from './font';
import { encodeIndexedPng } from './png';

const limits = {
  rows: 40,
  columns: 8,
  cellCharacters: 256,
  titleCharacters: 100,
  columnCharacters: 28
} as const;

const color = { page: 0, header: 1, body: 2, stripe: 3, ink: 4, divider: 5, headerInk: 6 } as const;
const palettes = {
  dark: Buffer.from('292b30464b572f3137383b43f0f1f4585d69ffffff', 'hex'),
  light: Buffer.from('e9edf3253750fffffff3f6fa18263bb3bdcbffffff', 'hex')
} as const;
type Theme = keyof typeof palettes;

export function parseTheme(value: unknown = 'dark'): Theme {
  if (value === 'dark' || value === 'light') return value;
  throw new Error('--theme must be dark or light');
}

const margin = 12;
const paddingX = 8;
const paddingY = 6;
const bodyScale = 2;
const titleScale = 3;
const advance = fontCell.width * bodyScale;
const lineHeight = (fontCell.height + 2) * bodyScale;
const titledHeight = (fontCell.height + 2) * titleScale + paddingY;
// Two consecutive non-final wraps consume at least columnCharacters + 2 characters.
const wrapPairs = Math.ceil((limits.cellCharacters - limits.columnCharacters) / (limits.columnCharacters + 2));
const maxRowHeight = 2 * paddingY + (2 * wrapPairs + 1) * lineHeight;
const maxWidth = 2 * margin + Math.max(
  limits.columns * (limits.columnCharacters * advance + 2 * paddingX),
  limits.titleCharacters * titleScale * fontCell.width
);
const maxHeight = 2 * margin + titledHeight + (limits.rows + 1) * maxRowHeight;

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
  if (width > maxWidth) throw new Error(`PNG width exceeds ${maxWidth} pixels`);
  if (height > maxHeight) throw new Error(`PNG height exceeds ${maxHeight} pixels`);
}

export function renderTable(value: unknown, theme: Theme) {
  const { title, matrix } = readTable(value);
  const columnChars = matrix[0].map((_, column) =>
    Math.min(limits.columnCharacters, Math.max(1, ...matrix.map(row => row[column].length))));
  const columnWidths = columnChars.map(chars => chars * advance + 2 * paddingX);
  const tableWidth = columnWidths.reduce((sum, column) => sum + column, 0);
  const width = 2 * margin + Math.max(tableWidth, title.length * titleScale * fontCell.width);
  const lines = matrix.map(row => row.map((cell, column) => wrap(cell, columnChars[column])));
  const rowHeights = lines.map(row => 2 * paddingY + lineHeight * Math.max(...row.map(cell => cell.length)));
  const titleHeight = title.length ? titledHeight : 0;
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
        const bits = glyph[row];
        for (let i = 0; i < fontCell.width - 1; i += 1) {
          if (bits & (0x40 >> i)) rect(x + (col * fontCell.width + i) * scale, y + row * scale, scale, scale, ink);
        }
      }
    });
  };

  draw(title, margin, margin, titleScale, color.ink);
  let y = margin + titleHeight;
  lines.forEach((row, rowIndex) => {
    const rowHeight = rowHeights[rowIndex];
    const isHeader = rowIndex === 0;
    const bodyBackground = rowIndex % 2 ? color.body : color.stripe;
    const background = isHeader ? color.header : bodyBackground;
    const ink = isHeader ? color.headerInk : color.ink;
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
  return { bytes: encodeIndexedPng(width, height, palettes[theme], scanlines), width, height, unsupportedCharacters };
}
