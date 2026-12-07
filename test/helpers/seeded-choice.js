'use strict';

// Low bits of a power-of-two LCG repeat with short periods, so choices scale the top bits. Math.imul keeps the product's low 32 bits, all a mod 2^31 step needs.
function seededChoice(seed) {
  return limit => {
    seed = (Math.imul(seed, 1103515245) + 12345) & 0x7fffffff;
    return Math.floor(seed / 2147483648 * limit);
  };
}

module.exports = { seededChoice };
