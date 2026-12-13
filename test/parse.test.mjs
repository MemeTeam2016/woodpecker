// Run with: node test/parse.test.mjs
import assert from 'node:assert/strict';
import { parsePuzzleFile, movetextTokens, resolveMove } from '../js/parse.js';
import { Chess } from '../vendor/chess.js';

let passed = 0;
const failures = [];
function test(name, fn) {
  try { fn(); passed++; } catch (e) { failures.push(`${name}: ${e.message}`); }
}
const one = (text, name) => {
  const r = parsePuzzleFile(text, name);
  return { ...r, p: r.puzzles[0] };
};

// ---------- movetext ----------
test('strips comments, nested variations, ; comments, NAGs, results', () => {
  assert.deepEqual(
    movetextTokens('1. e4 {c (x) ;y} e5 (1... c5 (2. Nf3 {z})) ; rest\n2. Nf3 $1 Nc6!? 1-0'),
    ['e4', 'e5', 'Nf3', 'Nc6!?']);
});
test('move numbers glued to moves and black ellipsis', () => {
  assert.deepEqual(movetextTokens('1.e4 1...e5 2... Nf6 *'), ['e4', 'e5', 'Nf6']);
});
test('a separate "e.p." after an en passant capture is ignored', () => {
  assert.deepEqual(movetextTokens('1. exd6 e.p. Ke7'), ['exd6', 'Ke7']);
});
test('unbalanced parens / braces do not throw', () => {
  movetextTokens('1. e4 ( e5 { unterminated');
  movetextTokens(') ) e4 }');
});
test('deep nesting is fast (no quadratic blow-up)', () => {
  const s = '('.repeat(200000) + 'e4' + ')'.repeat(200000);
  const t = Date.now();
  movetextTokens(s);
  assert.ok(Date.now() - t < 2000, `took ${Date.now() - t} ms`);
});

// ---------- move resolution ----------
test('SAN variants: check marks, 0-0, over-specified, promotion without =', () => {
  let c = new Chess('r3k2r/8/8/8/8/8/8/R3K2R w KQkq - 0 1');
  assert.equal(resolveMove(c, '0-0')?.san, 'O-O');
  assert.equal(resolveMove(c, 'O-O-O+')?.san, 'O-O-O');
  c = new Chess('7k/P7/8/8/8/8/8/K7 w - - 0 1');
  assert.equal(resolveMove(c, 'a8Q')?.promotion, 'q');
  assert.equal(resolveMove(c, 'a8=N')?.promotion, 'n');
  assert.equal(resolveMove(c, 'a7a8r')?.promotion, 'r');
  c = new Chess();
  assert.equal(resolveMove(c, 'Ng1f3')?.san, 'Nf3');
  assert.equal(resolveMove(c, 'Ngf3')?.san, 'Nf3');
  assert.equal(resolveMove(c, 'e2-e4')?.san, 'e4');
});
test('illegal / garbage tokens resolve to null', () => {
  const c = new Chess();
  for (const t of ['e5', 'Qh5', 'xyz', '', 'e2e5', 'O-O', '--', 'Z0']) assert.equal(resolveMove(c, t), null, t);
});
test('lowercase b is a pawn file, not a bishop', () => {
  const c = new Chess('4k3/8/8/2p5/1P6/8/8/4K3 w - - 0 1');
  assert.equal(resolveMove(c, 'bxc5')?.piece, 'p');
});

// ---------- PGN ----------
test('PGN with FEN tag, black to move, multi-move line', () => {
  const { p, errors } = one('[FEN "3r2k1/5ppp/8/8/8/8/5PPP/6K1 b - - 0 1"]\n\n1... Rd1# *');
  assert.deepEqual(errors, []);
  assert.deepEqual(p.solution, ['d8d1']);
});
test('PGN without FEN uses the start position', () => {
  const { p } = one('[Event "x"]\n\n1. e4 e5 2. Nf3 *');
  assert.deepEqual(p.solution, ['e2e4', 'e7e5', 'g1f3']);
});
test('PGN games separated without blank lines, tags on one line', () => {
  const r = parsePuzzleFile('[Event "a"] [FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n1. Rd8#\n[Event "b"]\n1. e4 *', 'x.pgn');
  assert.equal(r.puzzles.length, 2);
  assert.deepEqual(r.puzzles[0].solution, ['d1d8']);
  assert.equal(r.puzzles[0].label, 'a');
});
test('PGN with BOM and CRLF', () => {
  const { p } = one('﻿[Event "x"]\r\n[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\r\n\r\n1. Rd8# *\r\n');
  assert.deepEqual(p.solution, ['d1d8']);
});
test('PGN illegal move trims the solution and reports it', () => {
  const r = one('[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n1. Rd8# Kh7 *');
  assert.deepEqual(r.p.solution, ['d1d8']);
  assert.equal(r.errors.length, 1);
});
test('PGN with invalid FEN is skipped with an error', () => {
  const r = one('[FEN "not a fen"]\n1. e4 *\n\n[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n1. Rd8# *', 'x.pgn');
  assert.equal(r.puzzles.length, 1);
  assert.match(r.errors[0], /game 1/);
});
test('PGN position with no legal moves (already mate) is rejected', () => {
  const r = one('[FEN "3R2k1/5ppp/8/8/8/8/5PPP/6K1 b - - 1 1"]\n*', 'x.pgn');
  assert.equal(r.puzzles.length, 0);
  assert.match(r.errors[0], /no legal moves/);
});
test('PGN game with no moves becomes a no-solution puzzle', () => {
  const { p } = one('[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n*');
  assert.deepEqual(p.solution, []);
});
test('escaped quotes in tags', () => {
  const { p } = one('[Event "He said \\"mate\\""]\n[FEN "6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1"]\n1. Rd8# *');
  assert.deepEqual(p.solution, ['d1d8']);
});
test('HTML in labels stays plain text and is length-capped', () => {
  const { p } = one(`[Event "<img src=x onerror=alert(1)>${'a'.repeat(500)}"]\n1. e4 *`);
  assert.ok(p.label.startsWith('<img'));
  assert.ok(p.label.length <= 200);
});

// ---------- FEN / EPD ----------
test('FEN lines: full, 4-field, 2-field, with solution, comments, blanks', () => {
  const r = parsePuzzleFile([
    '# comment', '',
    '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1 Rd8#',
    '6rk/6pp/8/6N1/8/8/8/6K1 w - - Nf7#',
    '6rk/6pp/8/6N1/8/8/8/6K1 w',
    '\t6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1 | 1. Rd8#  ',
  ].join('\r\n'), 'x.fen');
  assert.deepEqual(r.errors, []);
  assert.deepEqual(r.puzzles.map((p) => p.solution), [['d1d8'], ['g5f7'], [], ['d1d8']]);
});
test('EPD bm with id and alternatives', () => {
  const { p, errors } = one('r1bqkb1r/pppp1ppp/2n2n2/4p2Q/2B1P3/8/PPPP1PPP/RNB1K1NR w KQkq - bm Qxf7#; id "scholar";', 'x.epd');
  assert.deepEqual(errors, []);
  assert.deepEqual(p.solution, ['h5f7']);
  assert.equal(p.label, 'scholar');
  const alt = one('4k3/8/8/8/8/8/8/R3K2R w KQ - bm Ra8+ Rh8+; id "two";', 'x.epd').p;
  assert.deepEqual(alt.solution, ['a1a8']);
  assert.deepEqual(alt.alts, ['h1h8']);
});
test('EPD with opcodes but no bm is a no-solution puzzle', () => {
  const { p } = one('6rk/6pp/8/6N1/8/8/8/6K1 w - - id "x"; c0 "y";', 'x.epd');
  assert.deepEqual(p.solution, []);
});
test('garbage lines are reported, good lines kept', () => {
  const r = parsePuzzleFile('hello world\n6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1\n8/8/8 w - -', 'x.txt');
  assert.equal(r.puzzles.length, 1);
  assert.equal(r.errors.length, 2);
});
test('impossible positions are rejected (two white kings, pawns on rank 8)', () => {
  const r = parsePuzzleFile('KK4k1/8/8/8/8/8/8/8 w - - 0 1\nP5k1/8/8/8/8/8/8/K7 w - - 0 1', 'x.fen');
  assert.equal(r.puzzles.length, 0);
});

// ---------- Lichess CSV ----------
const HEAD = 'PuzzleId,FEN,Moves,Rating,RatingDeviation,Popularity,NbPlays,Themes,GameUrl,OpeningTags';
test('Lichess CSV: first move is setup, label from id and rating', () => {
  const { p, errors } = one(`${HEAD}\n00sHx,q3k1nr/1pp1nQpp/3p4/1P2p3/4P3/B1PP1b2/B5PP/5K2 b k - 0 17,e8d7 a2e6 d7d8 f7f8,1760,80,83,72,mate mateIn2,https://lichess.org/yyznGmXs/black#34,`, 'p.csv');
  assert.deepEqual(errors, []);
  assert.deepEqual(p.setup, ['e8d7']);
  assert.deepEqual(p.solution, ['a2e6', 'd7d8', 'f7f8']);
  assert.equal(p.label, 'Lichess 00sHx · rating 1760');
});
test('CSV without header, with quotes and BOM', () => {
  const { p } = one('﻿"00sHx","q3k1nr/1pp1nQpp/3p4/1P2p3/4P3/B1PP1b2/B5PP/5K2 b k - 0 17","e8d7 a2e6 d7d8 f7f8"', 'p.csv');
  assert.deepEqual(p.solution, ['a2e6', 'd7d8', 'f7f8']);
});
test('CSV row with an illegal setup move is skipped', () => {
  const r = one(`${HEAD}\nbad,q3k1nr/1pp1nQpp/3p4/1P2p3/4P3/B1PP1b2/B5PP/5K2 b k - 0 17,a1a2 a2e6,1,1,1,1,,,`, 'p.csv');
  assert.equal(r.puzzles.length, 0);
  assert.match(r.errors[0], /setup/);
});

// ---------- misc ----------
test('empty and whitespace-only files', () => {
  for (const [t, n] of [['', 'a.pgn'], ['   \n\n', 'a.fen'], ['', 'a.csv'], [HEAD, 'a.csv']]) {
    assert.equal(parsePuzzleFile(t, n).puzzles.length, 0);
  }
});
test('binary junk does not throw', () => {
  const junk = Array.from({ length: 5000 }, (_, i) => String.fromCharCode((i * 7919) % 65535)).join('');
  parsePuzzleFile(junk, 'x.bin');
  parsePuzzleFile(junk, 'x.pgn');
  parsePuzzleFile(junk, 'x.csv');
});
test('large set (5000 puzzles) parses quickly', () => {
  const text = Array.from({ length: 5000 }, () => '6k1/5ppp/8/8/8/8/5PPP/3R2K1 w - - 0 1 Rd8#').join('\n');
  const t = Date.now();
  assert.equal(parsePuzzleFile(text, 'x.fen').puzzles.length, 5000);
  assert.ok(Date.now() - t < 5000, `took ${Date.now() - t} ms`);
});

console.log(`${passed} passed, ${failures.length} failed`);
for (const f of failures) console.log('  FAIL ' + f);
process.exit(failures.length ? 1 : 0);
