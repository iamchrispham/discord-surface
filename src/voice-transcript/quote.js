'use strict';

const { stripHiddenCharacters } = require('../../dist/hidden-characters');
const { splitReply } = require('../reply-text');

const QUOTE_FIRST_LINE = 'Automatic transcript of this voice message:';
// Markdown and mention characters are escaped, so nothing in the text renders, pings or leaves the quote.
const MARKUP = /[\\`*_~|<>@#[\]()-]/g;
// Escaping can double a code point, so a quoted line stays well under one message.
const LINE_CODE_POINTS = 900;

function quotedLines(line) {
  const characters = Array.from(stripHiddenCharacters(line));
  const lines = [];
  for (let start = 0; start === 0 || start < characters.length; start += LINE_CODE_POINTS) {
    lines.push(`> ${characters.slice(start, start + LINE_CODE_POINTS).join('').replace(MARKUP, '\\$&')}`);
  }
  return lines;
}

// The Gateway's quote of a transcript, in parts of one message each, every line of the text quoted.
function voiceTranscriptQuote(text) {
  return splitReply([QUOTE_FIRST_LINE, ...text.split(/\r\n|\r|\n/).flatMap(quotedLines)].join('\n'));
}

module.exports = { QUOTE_FIRST_LINE, voiceTranscriptQuote };
