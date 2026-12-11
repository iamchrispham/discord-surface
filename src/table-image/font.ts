// Each base-32 digit encodes one row of a five-pixel glyph.
const glyphs: Readonly<Record<string, string>> = {
  ' ': '0000000',
  '!': '4444404', '"': 'aa00000', '#': 'avava00', '$': '4fik5u4', '%': 'ph248hj',
  '&': 'champhf', "'": '4480000', '(': '2488842', ')': '8422248', '*': '00aea00',
  '+': '004e400', ',': '0000448', '-': '000e000', '.': '0000066', '/': '112488g',
  '0': 'ehjlphe', '1': '4c4444e', '2': 'eh1248v', '3': 'u11e11u', '4': '26aiv22',
  '5': 'vg0u11u', '6': '68guehe', '7': 'v124888', '8': 'ehhehhe', '9': 'ehhf12c',
  ':': '0660660', ';': '0660448', '<': '1248421', '=': '00v0v00', '>': 'g84248g',
  '?': 'eh12404', '@': 'ehnlnge',
  A: 'ehhvhhh', B: 'uhhuhhu', C: 'fhggghf', D: 'shhhhhs', E: 'vgguggv',
  F: 'vgguggg', G: 'fhgnhhf', H: 'hhhvhhh', I: 'e44444e', J: '7222iic',
  K: 'hikokih', L: 'ggggggv', M: 'hrllhhh', N: 'hpljhhh', O: 'ehhhhhe',
  P: 'uhhuggg', Q: 'ehhhlie', R: 'uhhukih', S: 'fgge11u', T: 'v444444',
  U: 'hhhhhhe', V: 'hhhhha4', W: 'hhhllra', X: 'hha4ahh', Y: 'hha4444', Z: 'v1248gv',
  '[': 'e88888e', '\\': 'gg88421', ']': 'e22222e', '^': '4ah0000', '_': '000000v',
  '`': '8420000',
  a: '00e1fhf', b: 'gguhhhu', c: '00fgggf', d: '11fhhhf', e: '00ehvgf',
  f: '68s8888', g: '0fhhf1e', h: 'gguhhhh', i: '40c444e', j: '20e222c',
  k: 'ggikoki', l: 'c44444e', m: '00qlhhh', n: '00uhhhh', o: '00ehhhe',
  p: '0uhhugg', q: '0fhhf11', r: '00moggg', s: '00fge1u',
  t: '88s8886', u: '00hhhif', v: '00hhha4', w: '00hhlla',
  x: '00ha4ah', y: '0hhhf1e', z: '00v248v',
  '{': '248g842', '|': '4444444', '}': '8421248', '~': '000dp00'
};

const placeholder = 'vhhlhhv';

export function glyphFor(character: string): string {
  return glyphs[character] ?? placeholder;
}

export function hasGlyph(character: string): boolean {
  return Object.hasOwn(glyphs, character);
}
