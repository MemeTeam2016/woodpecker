// Puzzle file parsing: PGN, FEN/EPD lines, and Lichess puzzle CSV.
// Every puzzle is normalised to { fen, setup: [uci], solution: [uci], label }.
//  - setup:    moves auto-played before the solver moves (Lichess CSV's first move)
//  - solution: alternating solver/opponent moves; empty = no stored answer
import { Chess } from '../vendor/chess.js';

export const START_FEN = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

export const moveToUci = (m) => m.from + m.to + (m.promotion || '');

// Find the legal move a token (SAN, sloppy SAN or UCI) refers to.
export function resolveMove(chess, token) {
  let t = String(token).trim();
  if (!t) return null;
  const moves = chess.moves({ verbose: true });
  const uci = /^([a-h][1-8])([a-h][1-8])([qrbnQRBN])?$/.exec(t);
  if (uci) {
    return moves.find((m) => m.from === uci[1] && m.to === uci[2] &&
      (m.promotion || '') === (uci[3] || '').toLowerCase()) || null;
  }
  t = t.replace(/[+#!?]+$/g, '').replace(/e\.p\.?$/, '')
    .replace(/^0-0-0$/, 'O-O-O').replace(/^0-0$/, 'O-O');
  const norm = (s) => s.replace(/[+#=]/g, '');
  const tn = norm(t);
  const exact = moves.find((m) => norm(m.san) === tn);
  if (exact) return exact;
  // Over- or under-specified SAN, e.g. "Ngf3", "e8Q", "Qd1-d4".
  const r = /^([KQRBN])?([a-h])?([1-8])?[x:-]?([a-h][1-8])=?([QRBNqrbn])?$/.exec(tn);
  if (!r) return null;
  const [, piece, ff, fr, to, promo] = r;
  const cands = moves.filter((m) =>
    m.piece === (piece ? piece.toLowerCase() : 'p') && m.to === to &&
    (!ff || m.from[0] === ff) && (!fr || m.from[1] === fr) &&
    (m.promotion || '') === (promo || '').toLowerCase());
  return cands.length === 1 ? cands[0] : null;
}

// Strip comments, variations, NAGs, move numbers and results from movetext.
export function movetextTokens(s) {
  s = s.replace(/\{[^}]*\}/g, ' ');
  let prev;
  do { prev = s; s = s.replace(/\([^()]*\)/g, ' '); } while (s !== prev);
  s = s.replace(/\$\d+/g, ' ');
  return s.split(/\s+/)
    .map((t) => t.replace(/^\d+\.+/, ''))
    .filter((t) => t && !/^(1-0|0-1|1\/2-1\/2|\*)$/.test(t));
}

function buildPuzzle({ fen, setup = [], moves = [], label = '' }) {
  const chess = new Chess(fen); // throws on an invalid FEN
  const play = (tok) => {
    const m = resolveMove(chess, tok);
    if (!m) return null;
    chess.move({ from: m.from, to: m.to, promotion: m.promotion });
    return moveToUci(m);
  };
  const setupUci = [];
  for (const tok of setup) {
    const u = play(tok);
    if (!u) throw new Error(`illegal setup move "${tok}"`);
    setupUci.push(u);
  }
  const solution = [];
  let warn = null;
  for (const tok of moves) {
    const u = play(tok);
    if (!u) { warn = `solution cut off at illegal move "${tok}"`; break; }
    solution.push(u);
  }
  return { puzzle: { fen: new Chess(fen).fen(), setup: setupUci, solution, label }, warn };
}

function fenFromTokens(tokens) {
  if (tokens.length < 2 || (tokens[0].match(/\//g) || []).length !== 7) return null;
  if (!/^[wb]$/.test(tokens[1])) return null;
  const castle = tokens[2] && /^(-|[KQkq]+)$/.test(tokens[2]) ? tokens[2] : null;
  const ep = tokens[3] && /^(-|[a-h][36])$/.test(tokens[3]) ? tokens[3] : null;
  if (castle && ep) {
    if (/^\d+$/.test(tokens[4] || '') && /^\d+$/.test(tokens[5] || '')) {
      return { fen: tokens.slice(0, 6).join(' '), used: 6 };
    }
    return { fen: `${tokens.slice(0, 4).join(' ')} 0 1`, used: 4 };
  }
  return { fen: `${tokens[0]} ${tokens[1]} - - 0 1`, used: 2 };
}

function parsePgn(text) {
  const games = [];
  let cur = { headers: {}, moves: '' };
  let inMoves = false;
  for (const raw of text.replace(/\r/g, '').split('\n')) {
    const line = raw.trim();
    const h = /^\[(\w+)\s+"((?:[^"\\]|\\.)*)"\s*\]$/.exec(line);
    if (h) {
      if (inMoves) { games.push(cur); cur = { headers: {}, moves: '' }; inMoves = false; }
      cur.headers[h[1]] = h[2];
      continue;
    }
    if (!line || line.startsWith('%')) continue;
    inMoves = true;
    cur.moves += ' ' + line;
  }
  if (inMoves || Object.keys(cur.headers).length) games.push(cur);

  return games.map((g, i) => {
    const hd = g.headers;
    const bits = [hd.Event, hd.White && hd.Black ? `${hd.White} – ${hd.Black}` : '']
      .filter((x) => x && x !== '?');
    return {
      where: `game ${i + 1}`,
      fen: hd.FEN || START_FEN,
      moves: movetextTokens(g.moves),
      label: bits.join(' · '),
    };
  });
}

function splitCsvLine(line) {
  const out = [];
  let cur = '', q = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (q) {
      if (c === '"' && line[i + 1] === '"') { cur += '"'; i++; }
      else if (c === '"') q = false;
      else cur += c;
    } else if (c === '"') q = true;
    else if (c === ',') { out.push(cur); cur = ''; }
    else cur += c;
  }
  out.push(cur);
  return out;
}

// Lichess puzzle database CSV: PuzzleId,FEN,Moves,Rating,...
// The first move in Moves is the opponent's; the solver answers it.
function parseCsv(text) {
  const lines = text.replace(/\r/g, '').split('\n').filter((l) => l.trim());
  if (!lines.length) return [];
  const head = splitCsvLine(lines[0]).map((h) => h.trim().toLowerCase());
  let fi = head.indexOf('fen'), mi = head.indexOf('moves');
  const idi = head.indexOf('puzzleid'), ri = head.indexOf('rating');
  const hasHeader = fi >= 0;
  const rows = hasHeader ? lines.slice(1) : lines;
  return rows.map((line, n) => {
    const cols = splitCsvLine(line);
    let f = fi, m = mi;
    if (!hasHeader) {
      f = cols.findIndex((c) => (c.match(/\//g) || []).length === 7);
      m = f + 1;
    }
    const moves = (cols[m] || '').trim().split(/\s+/).filter(Boolean);
    const label = [idi >= 0 && cols[idi] ? `Lichess ${cols[idi]}` : '',
      ri >= 0 && cols[ri] ? `rating ${cols[ri]}` : ''].filter(Boolean).join(' · ');
    return {
      where: `line ${n + (hasHeader ? 2 : 1)}`,
      fen: (cols[f] || '').trim(),
      setup: moves.slice(0, 1),
      moves: moves.slice(1),
      label,
    };
  });
}

// One position per line: "FEN [solution moves]" or EPD with a bm opcode.
function parseFenLines(text) {
  const out = [];
  text.replace(/\r/g, '').split('\n').forEach((raw, n) => {
    const line = raw.trim();
    if (!line || line.startsWith('#') || line.startsWith('//')) return;
    const tokens = line.split(/\s+/);
    const f = fenFromTokens(tokens);
    if (!f) { out.push({ where: `line ${n + 1}`, error: 'not a FEN' }); return; }
    const tail = tokens.slice(f.used).join(' ');
    let moves = [];
    const bm = /\bbm\s+([^;]+)/.exec(tail);
    const id = /\bid\s+"([^"]*)"/.exec(tail);
    if (bm) moves = [bm[1].trim().split(/\s+/)[0]];
    else if (!/;/.test(tail)) moves = movetextTokens(tail.replace(/[|,]/g, ' '));
    out.push({ where: `line ${n + 1}`, fen: f.fen, moves, label: id ? id[1] : '' });
  });
  return out;
}

export function parsePuzzleFile(text, name = '') {
  const lower = name.toLowerCase();
  const firstLine = (text.split(/\r?\n/).find((l) => l.trim()) || '').trim();
  let raw;
  if (lower.endsWith('.pgn') || /^\s*\[\w+\s+"/m.test(text)) raw = parsePgn(text);
  else if (lower.endsWith('.csv') || /^puzzleid,/i.test(firstLine)) raw = parseCsv(text);
  else raw = parseFenLines(text);

  const puzzles = [], errors = [];
  for (const r of raw) {
    if (r.error) { errors.push(`${r.where}: ${r.error}`); continue; }
    try {
      const { puzzle, warn } = buildPuzzle(r);
      if (warn) errors.push(`${r.where}: ${warn}`);
      puzzles.push(puzzle);
    } catch (e) {
      errors.push(`${r.where}: ${e.message}`);
    }
  }
  return { puzzles, errors };
}
