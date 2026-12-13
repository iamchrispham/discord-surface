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
