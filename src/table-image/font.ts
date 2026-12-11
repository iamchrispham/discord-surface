import { glyphAtlases } from './jetbrains-mono/glyphs';

export { glyphAtlases };
export type GlyphAtlas = typeof glyphAtlases.body;

const firstAscii = 32;
const lastAscii = 126;

export function hasGlyph(character: string): boolean {
  const code = character.charCodeAt(0);
  return character.length === 1 && code >= firstAscii && code <= lastAscii;
}

export function glyphFor(character: string, atlas: GlyphAtlas): Buffer {
  if (!hasGlyph(character)) return atlas.placeholder;
  const bytesPerGlyph = atlas.width * atlas.height / 4;
  const offset = (character.charCodeAt(0) - firstAscii) * bytesPerGlyph;
  return atlas.coverage.subarray(offset, offset + bytesPerGlyph);
}
