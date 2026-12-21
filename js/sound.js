// The same sounds as the opening trainer (openings/src/sound.js).
// Move sounds, made on the fly with the Web Audio API (no sound files to download or license):
// a snappy thunk for a move, a heavier slam for a capture and a soft buzz for a wrong move in training. Mute is kept in localStorage.

const KEY = 'woodpecker.muted';

let muted = false;
try { muted = localStorage.getItem(KEY) === '1'; } catch (e) { /* not important */ }

// muted or unmuted in another tab
export function onMuteChange(cb) {
  addEventListener('storage', (e) => { if (e.key === KEY) { muted = e.newValue === '1'; cb(); } });
}

export const isMuted = () => muted;
export function setMuted(m) {
  muted = !!m;
  try { localStorage.setItem(KEY, muted ? '1' : '0'); } catch (e) { /* not important */ }
}

let ctx = null;
function audio() {
  if (!ctx) {
    const AC = self.AudioContext || self.webkitAudioContext;
    if (!AC) return null;
    ctx = new AC();
  }
  if (ctx.state === 'suspended') ctx.resume();
  return ctx;
}

// ---- building blocks (each takes an audio context, an output node and a start time) ----

let noiseBuf = null;
function noise(c) {
  if (!noiseBuf || noiseBuf.sampleRate !== c.sampleRate) {
    noiseBuf = c.createBuffer(1, Math.floor(c.sampleRate * 0.3), c.sampleRate);
    const d = noiseBuf.getChannelData(0);
    let seed = 12345; // the same noise every time, so a sound never changes
    for (let i = 0; i < d.length; i++) { seed = (seed * 1103515245 + 12345) & 0x7fffffff; d[i] = (seed / 0x3fffffff) - 1; }
  }
  return noiseBuf;
}

function envelope(c, out, t, gain, dur) {
  const g = c.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.002);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  g.connect(out);
  return g;
}

/** A filtered noise burst. */
function burst(c, out, t, { type = 'lowpass', freq = 400, gain = 1, dur = 0.08 }) {
  const src = c.createBufferSource();
  src.buffer = noise(c);
  const f = c.createBiquadFilter();
  f.type = type;
  f.frequency.value = freq;
  src.connect(f).connect(envelope(c, out, t, gain, dur));
  src.start(t);
  src.stop(t + dur + 0.02);
}

/** A low sine "body" whose pitch drops, which gives the thud. */
function body(c, out, t, { freq, to, gain, dur }) {
  const o = c.createOscillator();
  o.frequency.setValueAtTime(freq, t);
  o.frequency.exponentialRampToValueAtTime(to, t + dur);
  o.connect(envelope(c, out, t, gain, dur));
  o.start(t);
  o.stop(t + dur + 0.02);
}

/** A buzzy tone, softened by a low-pass filter. */
function buzz(c, out, t, { freq, cutoff, gain, dur }) {
  const o = c.createOscillator();
  o.type = 'sawtooth';
  o.frequency.value = freq;
  const f = c.createBiquadFilter();
  f.type = 'lowpass';
  f.frequency.value = cutoff;
  const g = c.createGain();
  g.gain.setValueAtTime(0, t);
  g.gain.linearRampToValueAtTime(gain, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.001, t + dur);
  g.connect(out);
  o.connect(f).connect(g);
  o.start(t);
  o.stop(t + dur + 0.02);
}

const SOUNDS = {
  // snappy thunk: a light tap on top, a thud underneath
  move: (c, o, t) => {
    burst(c, o, t, { type: 'highpass', freq: 2500, gain: 0.35, dur: 0.015 });
    body(c, o, t, { freq: 170, to: 85, gain: 0.65, dur: 0.08 });
    burst(c, o, t, { freq: 350, gain: 0.8, dur: 0.05 });
  },
  // slam: harder and deeper
  capture: (c, o, t) => {
    burst(c, o, t, { type: 'highpass', freq: 2000, gain: 0.6, dur: 0.02 });
    body(c, o, t, { freq: 150, to: 45, gain: 1.0, dur: 0.16 });
    burst(c, o, t, { freq: 300, gain: 1.4, dur: 0.12 });
  },
  // the buzz alone, for when the move itself has already been heard
  buzz: (c, o, t) => buzz(c, o, t, { freq: 110, cutoff: 600, gain: 0.3, dur: 0.18 }),
  // wrong move in training: the piece lands, then a short soft buzz
  wrong: (c, o, t) => {
    SOUNDS.move(c, o, t);
    buzz(c, o, t + 0.08, { freq: 110, cutoff: 600, gain: 0.3, dur: 0.18 });
  },
};

/** Render a sound into any audio context (used by play() and by tests). */
export function renderSound(c, out, kind, t = c.currentTime) {
  if (!SOUNDS[kind]) return false;
  SOUNDS[kind](c, out, t);
  return true;
}

let lastAt = 0;
/** Play 'move', 'capture', 'wrong' or 'buzz'. */
export function play(kind) {
  if (muted) return;
  const c = audio();
  if (!c) return;
  const now = performance.now();
  if (now - lastAt < 35 && kind !== 'wrong' && kind !== 'buzz') return; // very fast scrolling: don't pile sounds on top of each other
  lastAt = now;
  const g = c.createGain();
  g.gain.value = 0.7; // keeps the loudest sound (a capture) from clipping
  g.connect(c.destination);
  renderSound(c, g, kind, c.currentTime + 0.005);
  setTimeout(() => g.disconnect(), 1000);
}

/** Play the sound for a move given as SAN. */
export const playMove = (san) => play(san && san.includes('x') ? 'capture' : 'move');

/** Browsers only allow sound after the first click or key press: unlock it then. */
export function unlockOnFirstGesture() {
  const go = () => {
    if (!muted) audio();
    removeEventListener('pointerdown', go, true);
    removeEventListener('keydown', go, true);
  };
  addEventListener('pointerdown', go, true);
  addEventListener('keydown', go, true);
}
