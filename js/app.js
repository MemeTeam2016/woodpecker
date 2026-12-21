import { Chess } from '../vendor/chess.js';
import { Chessground } from '../vendor/chessground.js';
import { parsePuzzleFile, resolveMove, moveToUci } from './parse.js';
import * as engine from './engine.js';
import { findLine } from './solver.js';
import { isMuted, setMuted, onMuteChange, play, playMove, unlockOnFirstGesture } from './sound.js';

const MAX_CYCLES = 7;
const DAY = 86400000;
const STATE_KEY = 'woodpecker.state.v1';
const SETTINGS_KEY = 'woodpecker.settings.v1';

const $ = (id) => document.getElementById(id);

// ---------- persistence ----------
function loadJson(key, fallback) {
  try { return JSON.parse(localStorage.getItem(key)) ?? fallback; } catch { return fallback; }
}
const UCI_RE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

// Rebuild a puzzle from untrusted data. full = also replay its moves.
function cleanPuzzle(p, full) {
  if (!p || typeof p !== 'object' || typeof p.fen !== 'string' || p.fen.length > 100) return null;
  const arr = (a) => (Array.isArray(a) ? a : []);
  const setup = arr(p.setup), solution = arr(p.solution), alts = arr(p.alts);
  if (![...setup, ...solution, ...alts].every((u) => typeof u === 'string' && UCI_RE.test(u))) return null;
  if (full) {
    try {
      const c = new Chess(p.fen);
      const play = (u) => c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
      setup.forEach(play);
      if (!c.moves().length) return null;
      for (const u of alts) { play(u); c.undo(); }
      solution.forEach(play);
    } catch { return null; }
  }
  const out = { fen: p.fen, setup: [...setup], solution: [...solution],
    label: typeof p.label === 'string' ? p.label.slice(0, 200) : '' };
  if (alts.length) out.alts = [...alts];
  if (p.src === 'sf') out.src = 'sf';
  return out;
}

function cleanState(s, full) {
  const empty = { set: null, cycles: [] };
  if (!s || typeof s !== 'object' || !s.set || !Array.isArray(s.set.puzzles)) return empty;
  // Results are keyed by puzzle number, so when a bad puzzle is dropped the
  // later results move down with their puzzles (newIndex[old] = new or -1).
  const cleaned = s.set.puzzles.map((p) => cleanPuzzle(p, full));
  const puzzles = cleaned.filter(Boolean);
  if (!puzzles.length) return empty;
  let kept = 0;
  const newIndex = cleaned.map((p) => (p ? kept++ : -1));
  const set = { name: String(s.set.name ?? 'Puzzle set').slice(0, 200),
    importedAt: num(s.set.importedAt) ?? Date.now(), puzzles };
  const cycles = [];
  for (const c of Array.isArray(s.cycles) ? s.cycles.slice(0, MAX_CYCLES) : []) {
    if (!c || typeof c !== 'object' || num(c.startedAt) === null) break;
    const results = {};
    for (const [k, r] of Object.entries(c.results && typeof c.results === 'object' ? c.results : {})) {
      const old = Number(k);
      const i = Number.isInteger(old) && old >= 0 && old < newIndex.length ? newIndex[old] : -1;
      if (i >= 0 && r && typeof r === 'object') {
        results[i] = { ok: r.ok === true, ms: Math.max(0, num(r.ms) ?? 0) };
        if (r.skipped === true) { results[i].skipped = true; results[i].ok = false; }
      }
    }
    const oldPos = Math.max(0, Math.floor(num(c.pos) ?? 0));
    const pos = Math.min(puzzles.length, newIndex.slice(0, oldPos).filter((i) => i >= 0).length + Math.max(0, oldPos - newIndex.length));
    let finishedAt = num(c.finishedAt);
    if (finishedAt === null && pos >= puzzles.length) finishedAt = Date.now();
    cycles.push({ n: cycles.length + 1, startedAt: c.startedAt, finishedAt, pos, results });
    if (finishedAt === null) break; // only the last cycle can be in progress
  }
  return { set, cycles };
}

let state = cleanState(loadJson(STATE_KEY, null), false);
let settings = loadSettings();
function loadSettings() {
  const s = loadJson(SETTINGS_KEY, {}) || {};
  return { autoNext: s.autoNext !== false, shuffle: s.shuffle === true };
}
function save() {
  try {
    localStorage.setItem(STATE_KEY, JSON.stringify(state));
    return true;
  } catch {
    toast('Couldn’t save: browser storage is full. Use “Export progress” to keep a copy.', 10000);
    return false;
  }
}
const saveSettings = () => { try { localStorage.setItem(SETTINGS_KEY, JSON.stringify(settings)); } catch { /* ignore */ } };

// ---------- helpers ----------
const pad = (n) => String(n).padStart(2, '0');
function fmtClock(ms) {
  const s = Math.max(0, Math.floor(ms / 1000));
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  return (d ? `${d}d ` : '') + `${pad(h)}:${pad(m)}:${pad(s % 60)}`;
}
function fmtSpan(ms) {
  if (ms >= DAY) return `${(ms / DAY).toFixed(1)} days`;
  if (ms >= 3600000) return `${(ms / 3600000).toFixed(1)} h`;
  return `${Math.max(1, Math.round(ms / 60000))} min`;
}
// Calendar day of the cycle: the day it started is Day 1.
function cycleDay(start, now = Date.now()) {
  const a = new Date(start), b = new Date(now);
  a.setHours(0, 0, 0, 0);
  b.setHours(0, 0, 0, 0);
  return Math.max(1, Math.round((b - a) / DAY) + 1);
}
const fmtDate = (t) => new Date(t).toLocaleString(undefined,
  { weekday: 'short', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });

let toastTimer;
const STAY = Infinity; // a toast that stays until it is clicked or replaced
function toast(msg, ms = 4000) {
  const el = $('toast');
  el.textContent = msg;
  el.hidden = false;
  clearTimeout(toastTimer);
  if (ms !== STAY) toastTimer = setTimeout(() => { el.hidden = true; }, ms);
}
$('toast').onclick = () => { $('toast').hidden = true; };
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;
const escapeHtml = (s) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));

// ---------- cycles ----------
const total = () => state.set?.puzzles.length || 0;
const activeCycle = () => { const c = state.cycles.at(-1); return c && !c.finishedAt ? c : null; };
const cycleMs = (c) => (c.finishedAt || Date.now()) - c.startedAt;
function goalMs(n) { // goal for cycle n (1-based) = half of cycle n-1
  const prev = state.cycles[n - 2];
  return n >= 2 && prev?.finishedAt ? (prev.finishedAt - prev.startedAt) / 2 : null;
}
// Skipped puzzles count as done, but not in the % correct.
function cycleStats(c) {
  const r = Object.values(c.results);
  const played = r.filter((x) => !x.skipped);
  const ok = played.filter((x) => x.ok).length;
  return { done: r.length, ok, skipped: r.length - played.length,
    pct: played.length ? Math.round((100 * ok) / played.length) : 0 };
}

function startCycle() {
  if (!total() || state.cycles.length >= MAX_CYCLES || activeCycle()) return;
  $('toast').hidden = true; // the import message would cover the puzzle
  state.cycles.push({ n: state.cycles.length + 1, startedAt: Date.now(), finishedAt: null, pos: 0, results: {} });
  pz = null; // drop the last puzzle of the previous cycle (it may still be replaying)
  save();
  render();
}

// ---------- board ----------
let cg = null;
let pz = null; // the puzzle being played
let orientation = 'white';

function ensureBoard() {
  if (cg) return;
  cg = Chessground($('board'), {
    animation: { duration: 200 },
    highlight: { lastMove: true, check: true },
    movable: { free: false, showDests: false, events: { after: onUserMove } },
    premovable: { enabled: false },
    drawable: { enabled: true },
  });
  window.addEventListener('resize', () => cg.redrawAll());
}

function destsOf(chess) {
  const dests = new Map();
  for (const m of chess.moves({ verbose: true })) {
    if (!dests.has(m.from)) dests.set(m.from, []);
    dests.get(m.from).push(m.to);
  }
  return dests;
}

function syncBoard(lastMove) {
  const chess = pz.chess;
  const turn = chess.turn() === 'w' ? 'white' : 'black';
  // After the puzzle is over the board is free: either side can move.
  const analysis = pz.done && !pz.busy;
  const canMove = analysis || (!pz.done && !pz.busy && turn === pz.solver);
  $('analysisBar').hidden = !analysis;
  cg.set({
    fen: chess.fen(),
    orientation,
    turnColor: turn,
    check: chess.inCheck(),
    lastMove,
    movable: { color: canMove ? (analysis ? turn : pz.solver) : undefined, dests: canMove ? destsOf(chess) : new Map() },
  });
}

function playUci(uci) {
  const m = pz.chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
  return m;
}

function loadPuzzle(index) {
  ensureBoard();
  const p = state.set.puzzles[index];
  const chess = new Chess(p.fen);
  const firstTurn = chess.turn() === 'w' ? 'white' : 'black';
  const solver = p.setup.length % 2 ? (firstTurn === 'white' ? 'black' : 'white') : firstTurn;
  pz = {
    index, p, chess, solver, step: 0, mistakes: 0, viewed: false, done: false, busy: false,
    mode: p.solution.length ? 'line' : 'open', startedAt: Date.now(),
  };
  const cur = pz;
  orientation = solver;
  $('promo').hidden = true;
  if (pz.mode === 'open' && engineOnline) engine.start().catch(() => { engineOnline = false; });
  $('engineOut').hidden = true;
  $('btnSolution').hidden = true;
  $('btnNext').hidden = true;
  $('selfGrade').hidden = true;
  $('puzzleLabel').textContent = [p.label, p.src === 'sf' ? 'solution found by Stockfish' : ''].filter(Boolean).join(' · ');
  if (p.setup.length) {
    pz.busy = true;
    syncBoard();
    setFeedback('', 'Watch your opponent’s move…');
    setTimeout(() => {
      if (pz !== cur) return;
      let last, m;
      for (const u of p.setup) { m = playUci(u); last = [u.slice(0, 2), u.slice(2, 4)]; }
      pz.busy = false;
      pz.startedAt = Date.now();
      syncBoard(last);
      playMove(m.san);
      promptTurn();
    }, 600);
  } else {
    syncBoard();
    promptTurn();
  }
  renderPuzzleHead();
}

function promptTurn() {
  const side = pz.solver === 'white' ? 'White' : 'Black';
  const extra = pz.mode === 'open'
    ? (engineOnline ? '<br><span class="small muted">No stored solution: Stockfish will check your move.</span>'
      : '<br><span class="small muted">No stored solution: grade yourself after your move.</span>')
    : '';
  setFeedback('', `<span class="big">Your turn</span>Find the best move for ${side}.${extra}`);
}

function setFeedback(kind, html) {
  const el = $('feedback');
  el.className = 'feedback ' + kind;
  el.innerHTML = html;
}

// ---------- moves ----------
function onUserMove(orig, dest) {
  const piece = pz.chess.get(orig);
  if (piece?.type === 'p' && (dest[1] === '8' || dest[1] === '1')) {
    askPromotion(piece.color, (promo) => handleMove(orig, dest, promo));
  } else {
    handleMove(orig, dest);
  }
}

function askPromotion(color, done) {
  const box = $('promo');
  const glyph = { q: '♛', r: '♜', b: '♝', n: '♞' };
  box.innerHTML = '';
  for (const r of ['q', 'r', 'b', 'n']) {
    const b = document.createElement('button');
    b.textContent = glyph[r];
    b.style.color = color === 'w' ? '#fff' : '#111';
    b.style.textShadow = color === 'w' ? '0 0 3px #000' : 'none';
    b.onclick = () => { box.hidden = true; done(r); };
    box.appendChild(b);
  }
  box.hidden = false;
}

async function handleMove(orig, dest, promo) {
  if (!pz || pz.busy) return;
  if (pz.done) return analysisMove(orig, dest, promo);
  let move;
  try { move = pz.chess.move({ from: orig, to: dest, promotion: promo }); } catch { syncBoard(); return; }
  const uci = moveToUci(move);
  const last = [orig, dest];

  if (pz.mode === 'line') {
    const expected = pz.p.solution[pz.step];
    const alt = pz.step === 0 && pz.p.alts?.includes(uci);
    if (uci === expected || alt || pz.chess.isCheckmate()) {
      pz.step++;
      syncBoard(last);
      playMove(move.san);
      if (pz.chess.isCheckmate() || pz.step >= pz.p.solution.length) return solved();
      setFeedback('good', `<span class="big">✓ ${move.san}</span>Best move! Keep going…`);
      pz.busy = true;
      pz.replyPending = true;
      syncBoard(last);
      const cur = pz;
      setTimeout(() => {
        if (pz !== cur || cur.done) return;
        pz.replyPending = false;
        const reply = pz.p.solution[pz.step];
        playMove(playUci(reply).san);
        pz.step++;
        pz.busy = false;
        syncBoard([reply.slice(0, 2), reply.slice(2, 4)]);
        if (pz.step >= pz.p.solution.length) return solved();
        setFeedback('good', `<span class="big">✓ Correct</span>Now find the next move.`);
      }, 450);
      return;
    }
    play('wrong');
    return wrong(move, last);
  }

  // No stored solution.
  pz.busy = true;
  syncBoard(last);
  playMove(move.san);
  if (engineOnline) {
    setFeedback('info', `You played <b>${move.san}</b>. Checking with Stockfish…`);
    const cur = pz;
    try {
      const verdict = await judgeWithEngine(pz.chess, uci);
      if (pz !== cur || cur.done) return;
      pz.busy = false;
      if (verdict.ok) return solved(`Stockfish agrees (${verdict.text}).`);
      play('buzz');
      return wrong(move, last, verdict.text);
    } catch {
      if (pz !== cur || cur.done) return;
      engineOnline = false; // engine failed: fall back to self-grading
    }
  }
  pz.busy = false;
  pz.done = true;
  syncBoard(last);
  setFeedback('info', `You played <b>${move.san}</b>. There is no stored solution, so check it
    (Lichess or Stockfish) and grade yourself.`);
  $('selfGrade').hidden = false;
}

function wrong(move, last, why = '') {
  pz.mistakes++;
  pz.busy = true;
  syncBoard(last);
  setFeedback('bad', `<span class="big">✗ ${move.san} isn’t the move</span>${why ? why + '<br>' : ''}Try again.`);
  $('btnSolution').hidden = false;
  const cur = pz;
  setTimeout(() => {
    if (pz !== cur || cur.done) return;
    pz.chess.undo();
    pz.busy = false;
    const h = pz.chess.history({ verbose: true }).at(-1);
    syncBoard(h ? [h.from, h.to] : undefined);
  }, 700);
}

function solved(note = '') {
  pz.done = true;
  syncBoard();
  const clean = pz.mistakes === 0 && !pz.viewed;
  record(clean);
  setFeedback(clean ? 'good' : 'info', clean
    ? `<span class="big">✓ Solved!</span>${note}`
    : `<span class="big">Solved</span>Counted as a miss because of the wrong try. ${note}`);
  $('btnSolution').hidden = true;
  showNext(clean && settings.autoNext);
}

function record(ok) {
  const c = activeCycle();
  if (!c || c.results[pz.index]) return;
  c.results[pz.index] = { ok, ms: Date.now() - pz.startedAt };
  c.pos = Math.max(c.pos, pz.index + 1);
  if (c.pos >= total()) c.finishedAt = Date.now();
  save();
  renderCycleCard();
  renderHistory();
}

function showNext(auto) {
  $('btnNext').hidden = false;
  const cur = pz;
  if (auto) setTimeout(() => { if (pz === cur && pz.done && !pz.stay) nextPuzzle(); }, 700);
}

// Drop the current puzzle from the set (for bad positions). Results in every
// cycle are keyed by puzzle number, so later results shift down by one.
function removePuzzle() {
  if (!pz) return;
  if (total() <= 1) { toast('This is the only puzzle in the set. Import a new set instead.'); return; }
  const i = pz.index;
  if (!confirm(`Remove puzzle ${i + 1} from "${state.set.name}"? It will be dropped from the set and from every cycle's results. This can't be undone (export progress first if unsure).`)) return;
  const prev = JSON.stringify(state);
  state.set.puzzles.splice(i, 1);
  for (const c of state.cycles) {
    const results = {};
    for (const [k, r] of Object.entries(c.results)) {
      const n = +k;
      if (n !== i) results[n > i ? n - 1 : n] = r;
    }
    c.results = results;
    if (c.pos > i) c.pos--;
    if (!c.finishedAt && c.pos >= total()) c.finishedAt = Date.now();
  }
  if (!save()) { state = JSON.parse(prev); return; }
  engine.stop();
  pz = null;
  toast(`Removed puzzle ${i + 1}. ${plural(total(), 'puzzle')} left in the set.`);
  render();
}

// Jump to puzzle n (1-based) in the current cycle. Forward: every puzzle
// before n without a result counts as done (skipped). Backward: results from
// puzzle n on are cleared so you play them again.
function jumpTo(n) {
  const c = activeCycle();
  if (!c || !pz || !Number.isInteger(n)) return;
  const cur = Math.min(pz.index, c.pos); // where you are in this cycle
  if (n < 1 || n > total()) { toast(`Pick a puzzle from 1 to ${total()}.`); return; }
  const i = n - 1;
  if (i === cur) return;
  const prev = JSON.stringify(state);
  if (i > cur) {
    const skip = [];
    for (let k = 0; k < i; k++) if (!c.results[k]) skip.push(k);
    if (skip.length && !confirm(`Skip to puzzle ${n}? ${plural(skip.length, 'unsolved puzzle')} before it will count as done (skipped; not counted in % correct).`)) return;
    for (const k of skip) c.results[k] = { ok: false, ms: 0, skipped: true };
  } else {
    const clear = Object.keys(c.results).map(Number).filter((k) => k >= i);
    if (clear.length && !confirm(`Go back to puzzle ${n}? Your results for ${plural(clear.length, 'puzzle')} from puzzle ${n} on in this cycle will be cleared so you can play them again.`)) return;
    for (const k of clear) delete c.results[k];
  }
  c.pos = i;
  if (!save()) { state = JSON.parse(prev); return; }
  engine.stop();
  pz = null;
  $('jumpNum').value = '';
  render();
}

function nextPuzzle() {
  if (!pz?.done) return;
  pz = null;
  render();
}

async function viewSolution() {
  if (!pz || pz.done || pz.replyPending) return;
  const cur = pz;
  pz.viewed = true;
  pz.done = true;
  $('btnSolution').hidden = true;
  record(false);
  if (pz.mode === 'open') { // no stored line: show the engine's instead
    setFeedback('info', 'Counted as a miss. Stockfish’s lines are below.');
    showNext(false);
    return engineAnalysis();
  }
  pz.busy = true;
  // Undo a wrong move that is still on the board.
  while (pz.chess.history().length > pz.p.setup.length + pz.step) pz.chess.undo();
  setFeedback('info', '<span class="big">Solution</span><span id="solLine"></span>');
  const out = [];
  for (let i = pz.step; i < pz.p.solution.length; i++) {
    await new Promise((r) => setTimeout(r, 650));
    if (pz !== cur) return;
    const u = pz.p.solution[i];
    const m = playUci(u);
    out.push(m.san);
    playMove(m.san);
    syncBoard([u.slice(0, 2), u.slice(2, 4)]);
    const el = $('solLine');
    if (el) el.textContent = out.join(' ');
  }
  pz.busy = false;
  syncBoard();
  showNext(false);
}

// ---------- Stockfish (in-browser) ----------
let engineOnline = engine.supported;

const scoreValue = (s) => (s.mate != null ? (s.mate > 0 ? 100000 - s.mate : -100000 - s.mate) : s.cp);
function scoreText(s, whiteToMove) {
  // UCI scores are from the side to move; show from White's point of view.
  const sign = whiteToMove ? 1 : -1;
  if (s.mate != null) return `#${sign * s.mate}`;
  const v = (sign * s.cp) / 100;
  return (v > 0 ? '+' : '') + v.toFixed(2);
}

// chess is AFTER the user's move; compare it with the engine's best at the root.
async function judgeWithEngine(chess, uci) {
  const hist = chess.history({ verbose: true });
  const rootFen = hist.length ? hist.at(-1).before : chess.fen();
  const [best, mine] = await Promise.all([
    engine.analyse({ fen: rootFen, movetime: 800, multipv: 1 }),
    engine.analyse({ fen: rootFen, movetime: 800, multipv: 1, searchmoves: [uci] }),
  ]);
  const b = best.lines[0]?.score, m = mine.lines[0]?.score;
  if (!b || !m) return { ok: true, text: 'no evaluation' };
  if (best.bestmove === uci) return { ok: true, text: 'engine’s top choice' };
  const bv = scoreValue(b), mv = scoreValue(m);
  const white = new Chess(rootFen).turn() === 'w';
  const ok = b.mate > 0 ? m.mate > 0 : bv - mv <= 60;
  return { ok, text: ok ? `${scoreText(m, white)}, close to best` : `Stockfish rates it ${scoreText(m, white)}.` };
}

// ---------- free analysis after the puzzle ----------
function snapshotEnd() {
  if (!pz.endMoves) {
    pz.endMoves = pz.chess.history({ verbose: true }).map(({ from, to, promotion }) => ({ from, to, promotion }));
  }
}
function lastMoveOf(chess) {
  const h = chess.history({ verbose: true }).at(-1);
  return h ? [h.from, h.to] : undefined;
}
function afterAnalysisChange() {
  pz.stay = true; // exploring: don't auto-advance
  syncBoard(lastMoveOf(pz.chess));
  const san = pz.chess.history().at(-1);
  if (san) playMove(san);
  if (!$('engineOut').hidden) scheduleAnalysis();
}
function analysisMove(orig, dest, promo) {
  snapshotEnd();
  try { pz.chess.move({ from: orig, to: dest, promotion: promo }); } catch { syncBoard(lastMoveOf(pz.chess)); return; }
  afterAnalysisChange();
}
function analysisUndo() {
  if (!pz?.done || pz.busy || !pz.chess.history().length) return;
  snapshotEnd();
  pz.chess.undo();
  afterAnalysisChange();
}
function backToPuzzle() {
  if (!pz?.done || pz.busy || !pz.endMoves) return;
  const c = new Chess(pz.p.fen);
  for (const m of pz.endMoves) c.move(m);
  pz.chess = c;
  afterAnalysisChange();
}
let analysisTimer;
let analysisSeq = 0;
function scheduleAnalysis() {
  clearTimeout(analysisTimer);
  engine.stop(); // cut the search for the old position short
  analysisTimer = setTimeout(engineAnalysis, 250);
}

async function engineAnalysis() {
  if (!pz || pz.replyPending) return;
  const cur = pz;
  const seq = ++analysisSeq;
  if (!pz.done) {
    if (!confirm('Seeing the engine line now counts this puzzle as a miss. Continue?')) return;
    pz.viewed = true;
    pz.done = true;
    $('btnSolution').hidden = true;
    while (pz.chess.history().length > pz.p.setup.length + pz.step) pz.chess.undo();
    record(false);
    syncBoard();
    setFeedback('info', 'Puzzle counted as a miss. See the engine lines below.');
    showNext(false);
  }
  pz.stay = true; // don't auto-advance while looking at the engine
  const out = $('engineOut');
  out.hidden = false;
  if (!engineOnline) {
    out.innerHTML = '<span class="muted">Stockfish couldn’t start in this browser. Use Open in Lichess instead.</span>';
    return;
  }
  const fen = pz.chess.fen();
  const white = fen.split(' ')[1] === 'w';
  out.innerHTML = '<span class="muted">Stockfish is thinking…</span>';
  try {
    const res = await engine.analyse({ fen, movetime: 2500, multipv: 3 });
    if (pz !== cur || seq !== analysisSeq) return; // the position has changed since
    if (!res.lines.length) { out.innerHTML = '<span class="muted">No legal moves in this position.</span>'; return; }
    out.innerHTML = res.lines.map((l) => {
      const c = new Chess(fen);
      const sans = [];
      for (const u of l.pv.slice(0, 10)) {
        const m = resolveMove(c, u);
        if (!m) break;
        c.move({ from: m.from, to: m.to, promotion: m.promotion });
        sans.push(m.san);
      }
      return `<div class="line"><span class="score mono">${scoreText(l.score, white)}</span> ${escapeHtml(sans.join(' '))}</div>`;
    }).join('') + `<div class="small muted">depth ${res.lines[0].depth}</div>`;
  } catch (e) {
    if (seq === analysisSeq) out.innerHTML = `<span class="muted">Engine error: ${escapeHtml(e.message)}</span>`;
  }
}

function openLichess() {
  if (!pz) return;
  pz.stay = true;
  const fen = pz.chess.fen().replace(/ /g, '_');
  // Lichess starts its engine off (it remembers if you turn it on), with the toggle available.
  window.open(`https://lichess.org/analysis/standard/${fen}?color=${orientation}`, '_blank', 'noopener');
}

// ---------- import / export ----------
function shuffle(a) {
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// ---------- solving imported positions with Stockfish ----------
let solving = null; // { stop, cancel } while positions are being analysed

async function solveMissing(puzzles) {
  const todo = puzzles.filter((p) => !p.solution.length);
  solving = { stop: false, cancel: false };
  $('solveOverlay').hidden = false;
  let found = 0, dropped = 0, longLines = 0, error = null;
  const t0 = Date.now();
  for (let i = 0; i < todo.length; i++) {
    const per = i ? (Date.now() - t0) / i : 0;
    $('solveText').textContent = `Position ${i + 1} of ${todo.length} · ${found} solved · ${dropped} discarded`
      + (i ? ` · about ${fmtSpan(per * (todo.length - i))} left` : '');
    $('solveBar').style.width = `${(100 * i) / todo.length}%`;
    const p = todo[i];
    const c = new Chess(p.fen);
    for (const u of p.setup) c.move({ from: u.slice(0, 2), to: u.slice(2, 4), promotion: u[4] });
    let line;
    try { line = await findLine(c.fen(), () => solving.stop || solving.cancel); } catch (e) { error = e; break; }
    const keep = (l) => { p.solution = l; p.src = 'sf'; found++; if (l.length > 1) longLines++; };
    if (solving.stop || solving.cancel) {
      if (line && !solving.cancel) keep(line); // Stop: keep the line found so far
      break;
    }
    if (line) keep(line); else { p.discard = true; dropped++; }
  }
  $('solveOverlay').hidden = true;
  const { cancel, stop } = solving;
  solving = null;
  if (cancel) return null;
  const kept = puzzles.filter((p) => p.solution.length && !p.discard);
  return { kept, found, dropped, longLines, notDone: todo.length - found - dropped, stopped: stop, error };
}

const keptOld = () => (state.set ? ` "${state.set.name}" is still loaded.` : '');

// Every way out of an import says what happened: an import must never just do nothing.
function importSet(text, name, replaceOk = false) {
  return runImport(text, name, replaceOk).catch((e) => {
    $('solveOverlay').hidden = true;
    solving = null;
    toast(`Importing ${name} failed: ${e?.message || e}.${keptOld()}`, STAY);
  });
}

async function runImport(text, name, replaceOk) {
  if (solving) { toast('Another import is still running.', 8000); return; }
  let { puzzles, errors } = parsePuzzleFile(text, name);
  if (!puzzles.length) {
    toast(`No puzzles found in ${name}.${errors.length ? '\n' + errors.slice(0, 3).join('\n') : ''}${keptOld()}`, STAY);
    return;
  }
  if (!replaceOk && state.cycles.length && !confirm(`Replace "${state.set.name}" with "${name}"? Your cycle progress on the current set will be cleared. (Export progress first if you want to keep it.)`)) {
    toast(`${name} was not imported.${keptOld()}`, STAY);
    return;
  }
  // Positions without a solution: let Stockfish find the one clear move, or drop them.
  const need = puzzles.filter((p) => !p.solution.length).length;
  let report = '';
  if (need && engineOnline) {
    const r = await solveMissing(puzzles);
    if (!r) { toast(`Import cancelled.${keptOld()}`, STAY); return; }
    puzzles = r.kept;
    report = `\nStockfish solved ${r.found} of ${need} positions (${r.longLines} with a multi-move line) and discarded ${plural(r.dropped, 'position')} with no single clear move.`;
    if (r.notDone) report += ` ${r.notDone} not analysed (${r.error ? 'Stockfish stopped working' : 'you stopped it'}).`;
    if (!puzzles.length) { toast(`No puzzles kept from ${name}.${report}${keptOld()}`, STAY); return; }
  } else if (need) {
    report = `\n${need} ${need === 1 ? 'has' : 'have'} no stored solution and Stockfish can’t run in this browser, so you’ll grade those yourself.`;
  }
  if (settings.shuffle) shuffle(puzzles);
  const prev = state;
  state = { set: { name: String(name).slice(0, 200), importedAt: Date.now(), puzzles }, cycles: [] };
  if (!save()) {
    state = prev;
    toast(`${plural(puzzles.length, 'puzzle')} is too much for this browser’s storage. Split the file into smaller sets.${keptOld()}`, STAY);
    return;
  }
  pz = null;
  let msg = `Imported ${plural(puzzles.length, 'puzzle')} from ${name}.${report}`;
  if (errors.length) msg += `\nSkipped/trimmed ${errors.length}: ${errors.slice(0, 3).join('; ')}${errors.length > 3 ? '…' : ''}`;
  toast(msg, STAY);
  render();
}

// ---------- import by book (PDF) ----------
// Accuracy measured on test books (exact positions, every square right).
const BOOK_WARNING =
  'Import by book reads the diagrams with image recognition, and it makes mistakes.\n\n' +
  '• Books made digitally (most modern e-books): in our tests about 97% of diagrams came out exactly right (92–100% depending on the book).\n' +
  '• Scanned paper books: much less reliable, roughly 70–90% exactly right, and some scans fail badly.\n\n' +
  'Diagrams that come out as impossible positions are skipped. Others may be subtly wrong (a misread piece), ' +
  'so if a puzzle looks odd, compare it with the book and use "Remove puzzle".\n\n' +
  'The PDF stays on your computer. Continue?';
let bookWorker = null;

function importBook(file) {
  if (solving || bookWorker) { toast('Another import is still running.', 8000); return; }
  if (!/\.pdf$/i.test(file.name) && file.type !== 'application/pdf') { toast(`${file.name} is not a PDF.`); return; }
  if (tooBig(file, MAX_PDF_FILE)) return;
  // Ask about replacing now, not after minutes of reading: a late question is easily missed or blocked.
  const replacing = state.set ? `This will replace "${state.set.name}"${state.cycles.length ? ' and clear its cycle progress (export progress first if you want to keep it)' : ''}.\n\n` : '';
  if (!confirm(replacing + BOOK_WARNING)) { toast(`${file.name} was not imported.${keptOld()}`, STAY); return; }
  const show = (text, frac) => {
    $('bookText').textContent = text;
    if (frac != null) $('bookBar').style.width = `${Math.round(frac * 100)}%`;
  };
  $('bookBar').style.width = '0%';
  show(`Reading ${file.name}…`);
  $('bookOverlay').hidden = false;
  const done = () => { bookWorker?.terminate(); bookWorker = null; $('bookOverlay').hidden = true; };
  file.arrayBuffer().then((buf) => {
    bookWorker = new Worker(new URL('./book-worker.js', import.meta.url), { type: 'module' });
    bookWorker.onmessage = ({ data }) => {
      if (data.type === 'status') show(data.text, data.frac);
      else if (data.type === 'error') { done(); toast(data.text + keptOld(), STAY); }
      else if (data.type === 'done') {
        done();
        const lines = data.epd.split('\n');
        const kept = lines.filter((l) => l.trim() && !l.startsWith('#')).length;
        const skipped = lines.filter((l) => l.startsWith('# [')).length;
        if (!kept) { toast(`No usable diagrams found in ${file.name}.${keptOld()}`, STAY); return; }
        toast(`Read ${plural(kept + skipped, 'diagram')} from ${file.name}; ${skipped} skipped as impossible positions.`, 8000);
        setTimeout(() => importSet(data.epd, file.name.replace(/\.pdf$/i, '') + ' (book)', true), 30);
      }
    };
    bookWorker.onerror = (e) => { done(); toast('The book converter failed to start' + (e.message ? `: ${e.message}.` : '.') + keptOld(), STAY); };
    bookWorker.postMessage({ pdf: buf, name: file.name }, [buf]);
  }).catch((e) => { done(); toast(`Could not read ${file.name}: ${e?.message || e}.${keptOld()}`, STAY); });
}

function exportProgress() {
  const blob = new Blob([JSON.stringify({ app: 'woodpecker', version: 1, state, settings }, null, 1)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = `woodpecker-progress-${new Date().toISOString().slice(0, 10)}.json`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 1000);
}

function importProgress(text) {
  let data;
  try { data = JSON.parse(text); } catch { toast('That file isn’t valid JSON.'); return; }
  const s = cleanState(data?.state, true);
  if (!s.set) { toast('That isn’t a Woodpecker progress file (or it has no valid puzzles).'); return; }
  const dropped = (data.state.set.puzzles?.length || 0) - s.set.puzzles.length;
  if (!confirm(`Replace your current set and progress with this backup (${plural(s.set.puzzles.length, 'puzzle')}, ${plural(s.cycles.length, 'cycle')})?`)) return;
  const prev = state;
  state = s;
  if (!save()) { state = prev; return; }
  if (data.settings && typeof data.settings === 'object') {
    settings = { autoNext: data.settings.autoNext !== false, shuffle: data.settings.shuffle === true };
    saveSettings();
    $('optAutoNext').checked = settings.autoNext;
    $('optShuffle').checked = settings.shuffle;
  }
  pz = null;
  render();
  toast(dropped > 0 ? `Progress restored. Skipped ${plural(dropped, 'invalid puzzle')}.` : 'Progress restored.');
}

// ---------- rendering ----------
function renderPuzzleHead() {
  if (!pz) return;
  $('puzzleNum').textContent = `Puzzle ${pz.index + 1} / ${total()}`;
  $('jumpNum').max = total();
  $('jumpNum').placeholder = String(pz.index + 1);
}

function renderCycleCard() {
  const el = $('cycleCard');
  if (!state.set) { el.innerHTML = '<h3>Cycle</h3><p class="small muted">Import a puzzle set to begin.</p>'; return; }
  const c = activeCycle();
  const dots = Array.from({ length: MAX_CYCLES }, (_, i) => {
    const cy = state.cycles[i];
    return `<i class="${cy?.finishedAt ? 'done' : cy ? 'cur' : ''}" title="Cycle ${i + 1}"></i>`;
  }).join('');

  if (!c) {
    const n = state.cycles.length;
    const last = state.cycles.at(-1);
    let body = '';
    if (n >= MAX_CYCLES) body = '<p>All 7 cycles complete. 🎉</p>';
    else if (last) {
      const g = goalMs(n + 1);
      body = `<div class="day"><small>Resting since ${fmtDate(last.finishedAt)}</small></div>
        <div class="goal">Next goal: <b>${fmtSpan(g)}</b> for cycle ${n + 1} (half of ${fmtSpan(cycleMs(last))}).</div>`;
    } else body = '<p class="small muted">Cycle 1 starts when you press Start.</p>';
    el.innerHTML = `<h3>Cycle</h3><div class="cycle-badge">${Math.min(n + 1, MAX_CYCLES)} <span>/ ${MAX_CYCLES}</span></div>${body}<div class="dots">${dots}</div>`;
    return;
  }

  const elapsed = Date.now() - c.startedAt;
  const day = cycleDay(c.startedAt);
  const st = cycleStats(c);
  const cn = state.cycles.length; // the active cycle is always the last one
  const g = goalMs(cn);
  let goalHtml;
  if (g) {
    const deadline = c.startedAt + g;
    const expected = Math.min(total(), (total() * elapsed) / g);
    const diff = Math.round(st.done - expected);
    const left = deadline - Date.now();
    const paceTxt = left < 0
      ? `<div class="pace behind">Past the goal by ${fmtSpan(-left)}. Finish strong!</div>`
      : `<div class="pace ${diff >= 0 ? 'ahead' : 'behind'}">${diff >= 0 ? `${plural(diff, 'puzzle')} ahead of pace` : `${plural(-diff, 'puzzle')} behind pace`} · ${fmtSpan(left)} left</div>`;
    goalHtml = `<div class="goal">Goal: finish in <b>${fmtSpan(g)}</b><br><span class="small">by ${fmtDate(deadline)} (half of cycle ${cn - 1})</span></div>${paceTxt}`;
  } else {
    goalHtml = '<div class="goal small">Cycle 1 has no time goal: take your time and aim for <b>85%+</b> correct. Its length sets the goal for cycle 2.</div>';
  }
  el.innerHTML = `
    <div class="cycle-top"><div class="cycle-badge">Cycle ${cn} <span>/ ${MAX_CYCLES}</span></div>
      <span class="small muted">started ${new Date(c.startedAt).toLocaleDateString()}</span></div>
    <div class="day">Day ${day}</div>
    <div class="elapsed mono" id="elapsedClock">${fmtClock(elapsed)}</div>
    ${goalHtml}
    <div class="progress"><div style="width:${(100 * st.done) / total()}%"></div></div>
    <div class="small muted" style="margin-top:6px">${st.done} / ${total()} done${st.skipped ? ` (${st.skipped} skipped)` : ''} · ${st.pct}% correct</div>
    <div class="dots">${dots}</div>`;
}

function renderHistory() {
  const rows = [];
  for (let i = 0; i < MAX_CYCLES; i++) {
    const c = state.cycles[i];
    const g = goalMs(i + 1);
    if (!c) {
      rows.push(`<tr class="muted"><td>${i + 1}</td><td>–</td><td>${g ? fmtSpan(g) : '–'}</td><td></td><td></td></tr>`);
      continue;
    }
    const st = cycleStats(c);
    const t = cycleMs(c);
    const cls = c.finishedAt && g ? (t <= g ? 'met' : 'missed') : '';
    rows.push(`<tr class="${c.finishedAt ? '' : 'cur'}"><td>${i + 1}</td>
      <td class="${cls}">${fmtSpan(t)}${c.finishedAt ? '' : '…'}</td>
      <td>${g ? fmtSpan(g) : '–'}</td><td>${st.done}/${total()}</td><td>${st.done ? st.pct + '%' : ''}</td></tr>`);
  }
  $('historyBody').innerHTML = rows.join('');
}

function render() {
  const hasSet = !!state.set;
  $('setName').textContent = hasSet ? state.set.name : '';
  $('setInfo').textContent = hasSet
    ? `${state.set.name}: ${plural(total(), 'puzzle')}, imported ${new Date(state.set.importedAt).toLocaleDateString()}.`
    : 'No set loaded.';
  const c = activeCycle();
  $('welcome').hidden = hasSet;
  $('btnDeleteAll').hidden = !hasSet;
  $('play').hidden = !c;
  $('between').hidden = !hasSet || !!c;

  if (hasSet && !c) {
    pz = null;
    const n = state.cycles.length;
    const btn = $('startCycle');
    if (n >= MAX_CYCLES) {
      $('betweenTitle').textContent = 'Woodpecker complete!';
      const first = state.cycles[0], last = state.cycles.at(-1);
      $('betweenText').innerHTML = `You solved ${plural(total(), 'puzzle')} seven times. Cycle 1 took ${fmtSpan(cycleMs(first))}; cycle 7 took ${fmtSpan(cycleMs(last))} with ${cycleStats(last).pct}% correct. Import a new set to start again.`;
      btn.hidden = true;
    } else if (n === 0) {
      $('betweenTitle').textContent = 'Ready for cycle 1';
      $('betweenText').innerHTML = `${plural(total(), 'puzzle')}. Go slowly and calculate each line fully: accuracy matters more than speed in cycle 1. The day counter starts when you press the button.`;
      btn.hidden = false;
      btn.textContent = 'Start cycle 1';
    } else {
      const last = state.cycles.at(-1);
      $('betweenTitle').textContent = `Cycle ${n} complete`;
      $('betweenText').innerHTML = `Took <b>${fmtSpan(cycleMs(last))}</b> with <b>${cycleStats(last).pct}%</b> correct.
        Rest a day or two, then start cycle ${n + 1}. Your goal will be <b>${fmtSpan(goalMs(n + 1))}</b>.`;
      btn.hidden = false;
      btn.textContent = `Start cycle ${n + 1}`;
    }
  }
  if (c && !pz) loadPuzzle(c.pos);
  renderCycleCard();
  renderHistory();
}

let lastMinute = -1;
function tick() {
  const c = activeCycle();
  if (c) {
    const el = $('elapsedClock');
    const minute = Math.floor(Date.now() / 60000);
    // Re-render fully once a minute (day number, pace); otherwise only the clock.
    if (!el || minute !== lastMinute) { lastMinute = minute; renderCycleCard(); }
    else el.textContent = fmtClock(Date.now() - c.startedAt);
  }
  if (pz && !pz.done && !pz.busy) $('puzzleClock').textContent = fmtClock(Date.now() - pz.startedAt).replace(/^00:/, '');
}

// ---------- wiring ----------
// Size limits so a wrong pick (a video, a disk image) can't freeze the tab.
const MAX_TEXT_FILE = 50 * 1024 * 1024;  // puzzle files and backups
const MAX_PDF_FILE = 500 * 1024 * 1024;  // books
const tooBig = (file, max) => file.size > max
  && (toast(`${file.name} is too large (${Math.round(file.size / 1048576)} MB; the limit is ${max / 1048576} MB).`, 8000), true);

function readFile(file, cb) {
  if (tooBig(file, MAX_TEXT_FILE)) return;
  const r = new FileReader();
  r.onload = () => cb(String(r.result), file.name);
  r.onerror = () => toast(`Could not read ${file.name}.`, 8000);
  r.readAsText(file);
}
document.querySelectorAll('.set-file').forEach((inp) => inp.addEventListener('change', () => {
  if (inp.files[0]) readFile(inp.files[0], (text, name) => {
    toast(`Importing ${name}…`, 60000);
    setTimeout(() => importSet(text, name), 30);
  });
  inp.value = '';
}));
document.querySelectorAll('.book-file').forEach((inp) => inp.addEventListener('change', () => {
  if (inp.files[0]) importBook(inp.files[0]);
  inp.value = '';
}));
$('bookCancel').onclick = () => { if (bookWorker) { bookWorker.terminate(); bookWorker = null; $('bookOverlay').hidden = true; toast(`Book import cancelled.${keptOld()}`, STAY); } };
$('backupFile').addEventListener('change', (e) => {
  if (e.target.files[0]) readFile(e.target.files[0], importProgress);
  e.target.value = '';
});
$('loadSample').onclick = async () => {
  const res = await fetch('samples/sample.pgn');
  importSet(await res.text(), 'sample.pgn');
};
$('startCycle').onclick = startCycle;
$('btnNext').onclick = nextPuzzle;
$('btnSolution').onclick = viewSolution;
$('btnLichess').onclick = openLichess;
$('btnEngine').onclick = engineAnalysis;
$('solveStop').onclick = () => { if (solving) { solving.stop = true; engine.stop(); } };
$('solveCancel').onclick = () => { if (solving) { solving.cancel = true; engine.stop(); } };
$('btnUndo').onclick = analysisUndo;
$('btnBackToPuzzle').onclick = backToPuzzle;
$('btnRemove').onclick = removePuzzle;
$('jumpForm').onsubmit = (e) => { e.preventDefault(); jumpTo(Number($('jumpNum').value)); };
$('btnFlip').onclick = () => { orientation = orientation === 'white' ? 'black' : 'white'; cg?.set({ orientation }); };
$('gradeRight').onclick = () => { $('selfGrade').hidden = true; record(true); setFeedback('good', '<span class="big">✓ Marked correct</span>'); showNext(settings.autoNext); };
$('gradeWrong').onclick = () => { $('selfGrade').hidden = true; record(false); setFeedback('bad', '<span class="big">✗ Marked as a miss</span>'); showNext(false); };
$('btnExport').onclick = exportProgress;
$('btnReset').onclick = () => {
  if (!state.cycles.length) return;
  if (!confirm('Clear all cycle progress for this set? The puzzles stay loaded.')) return;
  state.cycles = [];
  pz = null;
  save();
  render();
};

// Delete the puzzles and all progress. Confirmed by a second click on the button
// rather than a popup, since browsers can block popups.
let deleteArmed = 0, deleteTimer;
function disarmDelete() {
  clearTimeout(deleteTimer);
  deleteArmed = 0;
  $('btnDeleteAll').textContent = 'Delete set and start over';
}
$('btnDeleteAll').onclick = () => {
  if (solving || bookWorker) return;
  if (!deleteArmed) {
    deleteArmed = Date.now();
    $('btnDeleteAll').textContent = 'Click again to delete puzzles and progress';
    deleteTimer = setTimeout(disarmDelete, 6000);
    return;
  }
  if (Date.now() - deleteArmed < 500) return; // an accidental double-click
  disarmDelete();
  engine.stop();
  state = { set: null, cycles: [] };
  pz = null;
  save();
  render();
  toast('Puzzles and progress deleted. Import a new set to start again.', 8000);
};
$('optAutoNext').checked = settings.autoNext;
$('optAutoNext').onchange = (e) => { settings.autoNext = e.target.checked; saveSettings(); };
$('optShuffle').checked = settings.shuffle;
$('optShuffle').onchange = (e) => { settings.shuffle = e.target.checked; saveSettings(); };
document.addEventListener('keydown', (e) => {
  if (e.target.matches('input, textarea')) return;
  if ((e.key === 'Enter' || e.key === 'ArrowRight') && !$('btnNext').hidden && !$('play').hidden) nextPuzzle();
  if (e.key === 'ArrowLeft' && !$('analysisBar').hidden) analysisUndo();
});

// ---------- sound ----------
function showMute() {
  const m = isMuted();
  const text = m ? 'Sound is off: click to turn it on' : 'Mute sounds';
  $('btnMute').setAttribute('aria-pressed', String(m));
  $('btnMute').title = text;
}
$('btnMute').onclick = () => { setMuted(!isMuted()); showMute(); play('move'); };
onMuteChange(showMute);
unlockOnFirstGesture();
showMute();

// Another tab changed the progress: pick it up instead of overwriting it.
window.addEventListener('storage', (e) => {
  if (e.key === STATE_KEY) {
    state = cleanState(loadJson(STATE_KEY, null), false);
    pz = null;
    render();
  } else if (e.key === SETTINGS_KEY) {
    settings = loadSettings();
    $('optAutoNext').checked = settings.autoNext;
    $('optShuffle').checked = settings.shuffle;
  }
});

render();
setInterval(tick, 1000);
