// Reads every chess diagram in a PDF and returns them as EPD lines, using
// pdf2fen (Python) running on Pyodide. Everything is served from this site.
//
// in:  { pdf: ArrayBuffer, name: string }
// out: { type: 'status', text, frac? } ... then { type: 'done', epd } or { type: 'error', text }
import { loadPyodide } from '../vendor/pyodide/pyodide.mjs';

const base = new URL('../vendor/', import.meta.url).href;
const post = (m) => self.postMessage(m);

async function start() {
  post({ type: 'status', text: 'Loading the converter…' });
  const py = await loadPyodide({ indexURL: base + 'pyodide/', stdout: () => {} });
  post({ type: 'status', text: 'Loading image libraries…' });
  await py.loadPackage(['numpy', 'opencv-python', 'pymupdf', base + 'pyodide/chess-2.0.0-py3-none-any.whl'],
    { messageCallback: () => {}, errorCallback: () => {} });
  py.FS.mkdirTree('/work');
  for (const [src, dst] of [['pdf2fen/pdf2fen.py', 'pdf2fen.py'], ['pdf2fen/DejaVuSans.ttf', 'DejaVuSans.ttf']]) {
    const res = await fetch(base + src);
    if (!res.ok) throw new Error(`could not load ${src}`);
    py.FS.writeFile('/work/' + dst, new Uint8Array(await res.arrayBuffer()));
  }
  return py;
}

// pdf2fen reports progress on stderr ("\rscanning pages: 12/300  diagrams: 40")
function progressSink() {
  let line = '';
  return (c) => {
    if (c === 13 || c === 10) {
      const m = line.match(/scanning pages: (\d+)\/(\d+)\s+diagrams: (\d+)/);
      if (m) post({ type: 'status', text: `Scanning page ${m[1]} of ${m[2]} — ${m[3]} diagrams so far`, frac: 0.9 * m[1] / m[2] });
      else if (/recognising pieces/.test(line)) post({ type: 'status', text: 'Recognising the pieces…', frac: 0.92 });
      line = '';
    } else {
      line += String.fromCharCode(c);
    }
  };
}

self.onmessage = async (e) => {
  try {
    const py = await start();
    // keep the book's name for the puzzle labels, but only safe characters in the path
    const stem = String(e.data.name || 'book').replace(/\.pdf$/i, '').replace(/[^\w .,()&'-]+/g, '_').slice(0, 120) || 'book';
    const path = `/work/${stem}.pdf`;
    py.FS.writeFile(path, new Uint8Array(e.data.pdf));
    py.setStderr({ raw: progressSink() });
    py.globals.set('pdf_path', path);
    const rc = await py.runPythonAsync(`
import sys
sys.path.insert(0, '/work')
import pdf2fen
pdf2fen.REF_FONTS = ['/work/DejaVuSans.ttf']   # the font the site ships
pdf2fen.SYN_MAX = 30000                        # keep memory modest in the browser
pdf2fen.main([pdf_path, '-o', '/work/out.epd', '--jobs', '1'])
`);
    if (rc !== 0) { post({ type: 'error', text: 'No chess diagrams were found in this PDF.' }); return; }
    post({ type: 'done', epd: py.FS.readFile('/work/out.epd', { encoding: 'utf8' }) });
  } catch (err) {
    const msg = String(err && err.message || err);
    post({ type: 'error', text: /memory|alloc/i.test(msg)
      ? 'The browser ran out of memory reading this book. Try a smaller PDF.'
      : 'Could not read this PDF: ' + msg.split('\n').filter(Boolean).slice(-1)[0] });
  }
};
