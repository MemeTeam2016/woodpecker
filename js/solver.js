// Finds the solution of a position that has none. Stockfish looks at its two
// best moves: if the best one is clearly better than the second, it is an
// "only move". The line continues (opponent's best reply, then the next only
// move) for as long as every move to find is an only move. A position whose
// first move isn't an only move is no puzzle.
import { Chess } from '../vendor/chess.js';
import * as engine from './engine.js';

const MAX_TIME = 3000;   // ms per position at most
const REPLY_TIME = 800;  // ms for the opponent's reply
const MIN_DEPTH = 12;    // don't trust a verdict before this depth
const CLEAR_GAP = 0.35;  // win-chance gap (scale -1..1) between best and second best
const SHORT_MATE = 5;    // a mate this short is the point of the puzzle
const MAX_MOVES = 8;     // most moves the solver has to find in one line

// Lichess's win-chance curve: centipawns -> -1..1 from the side to move.
const winChance = (s) => (s.mate != null ? Math.sign(s.mate) : 2 / (1 + Math.exp(-0.00368208 * s.cp)) - 1);

// 'clear' | 'multi' for one depth's two best lines.
export function verdict(lines) {
  const [a, b] = lines;
  if (!a) return 'multi';
  if (!b) return 'clear';
  const am = a.score.mate, bm = b.score.mate;
  if (am === 1) return 'clear';                       // any mate in one is accepted when solving
  if (am > 0 && bm > 0) return 'multi';               // two different mates: more than one answer
  if (am > 0 && am <= SHORT_MATE) return 'clear';     // the only move that forces a short mate
  // Otherwise a mate counts as a win chance of 1, so it is only "clear" when
  // every other move is far from winning (not just a slower win).
  return winChance(a.score) - winChance(b.score) >= CLEAR_GAP ? 'clear' : 'multi';
}

const playUci = (c, u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });

// Resolves to the UCI only move, or null. With forced = true a position with a
// single legal move counts too (fine inside a line, pointless as a start).
export async function findClearMove(fen, forced = false) {
  const legal = new Chess(fen).moves({ verbose: true });
  if (!legal.length) return null;
  if (legal.length === 1) return forced ? legal[0].from + legal[0].to + (legal[0].promotion || '') : null;

  let last = null;       // verdict of the deepest finished depth
  let clearStreak = 0;   // consecutive depths with the same clear best move
  let multiStreak = 0;
  await engine.analyse({
    fen, movetime: MAX_TIME, multipv: 2,
    onDepth: (lines) => {
      const depth = lines[0].depth;
      const best = lines[0].pv[0];
      const v = verdict(lines);
      clearStreak = v === 'clear' && last?.v === 'clear' && last.best === best ? clearStreak + 1 : v === 'clear' ? 1 : 0;
      multiStreak = v === 'multi' ? multiStreak + 1 : 0;
      last = { v, best, depth };
      // Stop as soon as the answer is settled either way.
      return (depth >= MIN_DEPTH && clearStreak >= 2) || (depth >= MIN_DEPTH + 4 && multiStreak >= 3);
    },
  });
  return last && last.v === 'clear' && last.depth >= MIN_DEPTH - 4 ? last.best : null;
}

// The whole solution: [move, reply, move, ...], ending on the solver's move,
// or null when even the first move isn't an only move.
// stopped() is checked between searches so the import can be stopped.
export async function findLine(fen, stopped = () => false) {
  const c = new Chess(fen);
  const line = [];
  let reply = null;
  for (let n = 0; n < MAX_MOVES && !stopped(); n++) {
    const move = await findClearMove(c.fen(), n > 0);
    if (!move) break;
    if (reply) line.push(reply);
    line.push(move);
    playUci(c, move);
    if (c.isGameOver() || stopped()) break;
    const r = await engine.analyse({ fen: c.fen(), movetime: REPLY_TIME, multipv: 1 });
    if (!r.bestmove) break;
    reply = r.bestmove;
    playUci(c, reply);
    if (c.isGameOver()) break; // the line can't end on the opponent's move
  }
  return line.length ? line : null;
}
