// Finds the solution of a position that has none: Stockfish looks at its two
// best moves. If the best one is clearly better than the second, that move is
// the solution. If more than one move works, the position is no puzzle.
import { Chess } from '../vendor/chess.js';
import * as engine from './engine.js';

const MAX_TIME = 3000;   // ms per position at most
const MIN_DEPTH = 12;    // don't trust a verdict before this depth
const CLEAR_GAP = 0.35;  // win-chance gap (scale -1..1) between best and second best

// Lichess's win-chance curve: centipawns -> -1..1 from the side to move.
const winChance = (s) => (s.mate != null ? Math.sign(s.mate) : 2 / (1 + Math.exp(-0.00368208 * s.cp)) - 1);

// 'clear' | 'multi' for one depth's two best lines.
export function verdict(lines) {
  const [a, b] = lines;
  if (!a) return 'multi';
  if (!b) return 'clear';
  const am = a.score.mate, bm = b.score.mate;
  if (am === 1) return 'clear';            // any mate in one is accepted when solving
  if (am > 0 && bm > 0) return 'multi';    // two different mates: more than one answer
  // A mate counts as a win chance of 1, so a mate is only "clear" when every
  // other move is far from winning (not just a slower win).
  return winChance(a.score) - winChance(b.score) >= CLEAR_GAP ? 'clear' : 'multi';
}

// Resolves to the UCI move, or null when there is no single clear move.
export async function findClearMove(fen) {
  const legal = new Chess(fen).moves({ verbose: true });
  if (!legal.length) return null;
  if (legal.length === 1) return null; // a forced move isn't a puzzle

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
