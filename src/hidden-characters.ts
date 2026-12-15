const HIDDEN_CODE_POINT = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u;
const HIDDEN_CHARACTERS = new RegExp(HIDDEN_CODE_POINT.source, 'gu');

export function isHiddenCodePoint(value: string): boolean {
  return HIDDEN_CODE_POINT.test(value);
}

export function escapeCodePoint(value: string): string {
  let escaped = '';
  for (let index = 0; index < value.length; index += 1) {
    escaped += '\\u' + value.charCodeAt(index).toString(16).padStart(4, '0');
  }
  return escaped;
}

export function escapeHiddenCharacters(value: string): string {
  return value.replace(HIDDEN_CHARACTERS, escapeCodePoint);
}

export function stripHiddenCharacters(value: string): string {
  return value.replace(HIDDEN_CHARACTERS, '');
}

const LAYOUT_CONTROLS = /[\t-\r]+/gu;
const PREVIEW_WHITESPACE = /[^\S\uFEFF]+/gu;
const EDGE_WHITESPACE = /[^\S\uFEFF\u2028\u2029]/u;

export function boundedSingleLineDisplay(value: string, limit: number,
  { collapseWhitespace = false, ellipsis = '' } = {}): string {
  const whitespace = collapseWhitespace ? PREVIEW_WHITESPACE : LAYOUT_CONTROLS;
  const normalized = value.replace(whitespace, ' ');
  let start = 0;
  let end = normalized.length;
  while (start < end && EDGE_WHITESPACE.test(normalized[start])) start += 1;
  while (end > start && EDGE_WHITESPACE.test(normalized[end - 1])) end -= 1;
  let display = '';
  let ellipsisBoundary = 0;
  for (const character of normalized.slice(start, end)) {
    const segment = isHiddenCodePoint(character) ? escapeCodePoint(character) : character;
    if (display.length + segment.length > limit) {
      return ellipsis ? display.slice(0, ellipsisBoundary).trimEnd() + ellipsis : display;
    }
    display += segment;
    if (display.length <= limit - ellipsis.length) ellipsisBoundary = display.length;
  }
  return display;
}
