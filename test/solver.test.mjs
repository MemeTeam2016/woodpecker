// Run with: node test/solver.test.mjs  (verdict rules only; the engine runs in the browser)
import assert from 'node:assert/strict';
import { verdict } from '../js/solver.js';

const L = (...scores) => scores.map((s, i) => ({ depth: 20, score: s, pv: ['a1a2'] }));
const cases = [
  ['mate in 1, other moves lose', L({ mate: 1 }, { cp: -300 }), 'clear'],
  ['mate in 1, other moves also mate', L({ mate: 1 }, { mate: 3 }), 'clear'],
  ['two different mates in 3', L({ mate: 3 }, { mate: 3 }), 'multi'],
  ['mate in 4 vs slower mate', L({ mate: 4 }, { mate: 9 }), 'multi'],
  ['short mate, other moves merely win', L({ mate: 3 }, { cp: 900 }), 'clear'],
  ['long mate, other moves still crushing', L({ mate: 9 }, { cp: 900 }), 'multi'],
  ['mate in 5, other moves only equal', L({ mate: 5 }, { cp: 20 }), 'clear'],
  ['wins a piece vs equal', L({ cp: 320 }, { cp: 10 }), 'clear'],
  ['two ways to stay winning', L({ cp: 800 }, { cp: 450 }), 'multi'],
  ['small edge vs equal', L({ cp: 60 }, { cp: 0 }), 'multi'],
  ['only move to hold the draw', L({ cp: 0 }, { cp: -250 }), 'clear'],
  ['lost either way', L({ cp: -700 }, { cp: -1200 }), 'multi'],
  ['getting mated either way', L({ mate: -3 }, { mate: -2 }), 'multi'],
  ['only one line reported', L({ cp: 50 }), 'clear'],
  ['no lines', [], 'multi'],
];
let fails = 0;
for (const [name, lines, want] of cases) {
  const got = verdict(lines);
  if (got !== want) { fails++; console.log(`FAIL ${name}: got ${got}, want ${want}`); }
}
console.log(`${cases.length - fails} passed, ${fails} failed`);
process.exit(fails ? 1 : 0);
