// Stockfish 19 lite (single-threaded WebAssembly) running in a Web Worker.
// analyse() returns { bestmove, lines: [{ depth, score: {cp}|{mate}, pv: [uci] }] }.
const ENGINE_URL = new URL('../vendor/stockfish/stockfish-19-lite-single.js', import.meta.url);

let worker = null;
let ready = null;
let listener = null;
let failPending = null; // rejects the search in progress if the worker dies
let queue = Promise.resolve();

function reset() {
  worker?.terminate();
  worker = null;
  ready = null;
  listener = null;
}

export const supported = typeof Worker !== 'undefined' && typeof WebAssembly !== 'undefined';

export function start() {
  if (ready) return ready;
  ready = new Promise((resolve, reject) => {
    worker = new Worker(ENGINE_URL);
    const timer = setTimeout(() => reject(new Error('Stockfish took too long to load')), 30000);
    worker.onerror = (e) => {
      const err = new Error(e.message || 'Stockfish stopped working');
      clearTimeout(timer);
      reject(err);
      failPending?.(err);
    };
    worker.onmessage = (e) => {
      const line = String(e.data);
      if (listener) listener(line);
      else if (line === 'uciok') worker.postMessage('isready');
      else if (line === 'readyok') { clearTimeout(timer); resolve(); }
    };
    worker.postMessage('uci');
  });
  ready.catch(reset);
  return ready;
}

function parseInfo(tokens) {
  const d = {};
  for (let i = 1; i < tokens.length; i++) {
    const t = tokens[i];
    if (t === 'depth') d.depth = +tokens[++i];
    else if (t === 'multipv') d.multipv = +tokens[++i];
    else if (t === 'score') {
      d.score = { [tokens[i + 1]]: +tokens[i + 2] };
      i += 2;
      if (tokens[i + 1] === 'lowerbound' || tokens[i + 1] === 'upperbound') return null;
    } else if (t === 'pv') { d.pv = tokens.slice(i + 1); break; }
  }
  return d.score && d.pv ? d : null;
}

// onDepth(lines) is called each time every MultiPV line of a depth is in;
// return true from it to end the search there.
async function run({ fen, movetime = 1000, multipv = 1, searchmoves = [], onDepth }) {
  await start();
  return new Promise((resolve, reject) => {
    const lines = {};
    let stopped = false;
    const fail = (err) => { clearTimeout(timer); failPending = null; reset(); reject(err); };
    const timer = setTimeout(() => fail(new Error('Stockfish stopped responding')), movetime + 15000);
    failPending = fail;
    listener = (line) => {
      if (line.startsWith('bestmove')) {
        clearTimeout(timer);
        failPending = null;
        listener = null;
        const best = line.split(/\s+/)[1];
        resolve({
          bestmove: !best || best === '(none)' ? null : best,
          lines: Object.keys(lines).sort((a, b) => a - b).map((k) => lines[k]),
        });
      } else if (line.startsWith('info ') && line.includes(' pv ') && line.includes(' score ')) {
        const info = parseInfo(line.split(/\s+/));
        if (info) {
          const k = info.multipv || 1;
          delete info.multipv;
          lines[k] = info;
          if (onDepth && !stopped && k === multipv && onDepth(Object.keys(lines).sort((a, b) => a - b).map((n) => lines[n]))) {
            stopped = true;
            worker.postMessage('stop');
          }
        }
      }
    };
    worker.postMessage(`setoption name MultiPV value ${multipv}`);
    worker.postMessage(`position fen ${fen}`);
    worker.postMessage(`go movetime ${movetime}${searchmoves.length ? ' searchmoves ' + searchmoves.join(' ') : ''}`);
  });
}

// Finish the running search early (it still reports its best line so far).
export function stop() {
  if (worker && listener) worker.postMessage('stop');
}

// Searches run one at a time.
export function analyse(opts) {
  const p = queue.then(() => run(opts));
  queue = p.catch(() => {});
  return p;
}
