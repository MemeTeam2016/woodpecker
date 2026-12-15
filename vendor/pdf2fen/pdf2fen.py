#!/usr/bin/env python3
"""
pdf2fen.py - find every chess diagram in a PDF and convert it to a FEN.

How it works
  1. Each page is rendered to a grayscale image.
  2. Boards are found by looking for square regions whose 8x8 cells alternate
     light/dark (works for coloured, grey, hatched and outlined boards, whether
     the diagram is vector art, a chess font or an embedded/scanned image).
  3. Pieces are recognised automatically - no labelling needed. Colour comes
     from how light a piece is inside, compared with pieces of the same
     outline; type comes from grouping look-alike squares across the whole
     PDF and choosing labels that match reference piece sets
     and obey the rules every diagram follows (one king per side, no pawns on
     the first/last rank). See "Piece recognition" below.
  4. Side to move: a filled/empty marker box beside the board, else "White/Black
     to move" in the text next to it, else whichever side makes the position
     legal (White if both are).

Usage
  python pdf2fen.py book.pdf                      # print FENs
  python pdf2fen.py book.pdf -o fens.csv          # also write a CSV
  python pdf2fen.py book.pdf -o puzzles.epd       # file for the Woodpecker Trainer site
  python pdf2fen.py book.pdf --pages 10-40 --crops out/   # save board crops
  python pdf2fen.py book.pdf --flipped            # diagrams have Black at bottom

Requires: pip install pymupdf opencv-python numpy python-chess
"""
from __future__ import annotations

import argparse
import csv
import os
import re
import sys
from dataclasses import dataclass, field

import cv2
import numpy as np

try:
    import pymupdf as fitz
except ImportError:  # older PyMuPDF
    import fitz

try:
    import chess
    import chess.svg
except ImportError:
    chess = None

PIECE_LABELS = "KQRBNPkqrbnp"


# --------------------------------------------------------------------------- #
# Board detection
# --------------------------------------------------------------------------- #
@dataclass
class Board:
    page: int            # 1-based
    index: int           # diagram number on the page, 1-based
    x: float             # top-left / size in rendered pixels
    y: float
    s: float             # width
    score: float
    scale: float         # rendered pixels per PDF point
    img: np.ndarray = field(repr=False, default=None)   # board crop (gray), made square
    labels: list = field(default_factory=list)            # 64 labels, a8..h1
    to_move: str = None  # "w"/"b" if the page says; None = not shown
    sy: float = None     # height, if it differs from the width

    @property
    def pdf_rect(self):
        k = 1.0 / self.scale
        return (self.x * k, self.y * k, (self.x + self.s) * k, (self.y + (self.sy or self.s)) * k)


_PARITY = (np.add.outer(np.arange(8), np.arange(8)) % 2).astype(bool)   # True = dark


def _checker_score(ii, x, y, s, sy=None) -> float:
    return float(_checker_scores(ii, np.array([float(x)]), np.array([float(y)]), s, sy)[0])


def _checker_scores(ii, X, Y, s, sy=None):
    """Checkerboard score for many top-left corners (X, Y) of one board size
    (s wide, sy tall - boards in stretched images aren't always square)."""
    cs, cy = s / 8.0, (sy or s) / 8.0
    idx, idy = np.arange(8) * cs, np.arange(8) * cy
    H, W = ii.shape[0] - 1, ii.shape[1] - 1

    def ring(a, b):
        xa = np.clip(np.rint(X[:, None] + idx + a * cs), 0, W).astype(np.intp)
        xb = np.clip(np.rint(X[:, None] + idx + b * cs), 0, W).astype(np.intp)
        ya = np.clip(np.rint(Y[:, None] + idy + a * cy), 0, H).astype(np.intp)
        yb = np.clip(np.rint(Y[:, None] + idy + b * cy), 0, H).astype(np.intp)
        # (N, 8 rows, 8 cols)
        S = (ii[yb[:, :, None], xb[:, None, :]] - ii[ya[:, :, None], xb[:, None, :]]
             - ii[yb[:, :, None], xa[:, None, :]] + ii[ya[:, :, None], xa[:, None, :]])
        A = (yb - ya)[:, :, None] * (xb - xa)[:, None, :]
        return S, A

    so, ao = ring(0.04, 0.96)
    si, ai = ring(0.14, 0.86)
    m = (so - si) / np.maximum(ao - ai, 1)
    light = m[:, ~_PARITY]
    dark = m[:, _PARITY]
    lm, dm = light.mean(1), dark.mean(1)
    diff = lm - dm
    mid = ((lm + dm) / 2)[:, None]
    consistent = ((light > mid).sum(1) + (dark < mid).sum(1)) / 64.0
    spread = np.sqrt((light.var(1) + dark.var(1)) / 2) + 3.0
    return np.where(diff < 12, 0.0, diff / spread * consistent)


def _polish(ii, best, step):
    """Hill-climb (x, y, size), halving the step each round, down to 0.5 px."""
    def search(xs, ys, ss):
        nonlocal best
        for s in ss:
            for yy in ys:
                for xx in xs:
                    sc = _checker_score(ii, xx, yy, s)
                    if sc > best[0]:
                        best = (sc, xx, yy, s)

    while step > 0.5:
        step /= 2.0
        while True:
            prev = best
            _, bx, by, bs = best
            r = np.array([-step, 0.0, step])
            search(bx + r, by + r, bs + r)
            if best is prev:
                break
    return best


def _polish_rect(ii, sc, x, y, s, step=1.0):
    """Hill-climb x, y, width and height separately, down to 0.5 px."""
    best = (sc, x, y, s, s)
    while step >= 0.5:
        improved = True
        while improved:
            improved = False
            _, bx, by, bw, bh = best
            for dx in (-step, 0, step):
                for dy in (-step, 0, step):
                    for dw in (-step, 0, step):
                        for dh in (-step, 0, step):
                            v = _checker_score(ii, bx + dx, by + dy, bw + dw, bh + dh)
                            if v > best[0] + 1e-9:
                                best = (v, bx + dx, by + dy, bw + dw, bh + dh)
                                improved = True
        step /= 2.0
    return best


def _refine(ii, x, y, w, h):
    """Search for the best-fitting 8x8 grid inside/around a candidate box."""
    s0 = float(min(w, h))
    best = (-1.0, x, y, s0)

    step = max(1.0, s0 / 48.0)
    ss = np.arange(0.80 * s0, 1.03 * s0 + 1e-6, step)
    xs = np.arange(x - 0.02 * s0, x + max(w, s0) - 0.80 * s0 + 1e-6, step)
    ys = np.arange(y - 0.02 * s0, y + max(h, s0) - 0.80 * s0 + 1e-6, step)
    # coarse search (vectorised per size), keeping the board inside the box
    for s in ss:
        X, Y = np.meshgrid(xs[xs + s <= x + w + 0.03 * s0], ys[ys + s <= y + h + 0.03 * s0])
        if X.size == 0:
            continue
        sc = _checker_scores(ii, X.ravel(), Y.ravel(), s)
        k = int(sc.argmax())
        if sc[k] > best[0]:
            best = (float(sc[k]), float(X.ravel()[k]), float(Y.ravel()[k]), float(s))
    if best[0] <= 0:
        return best
    return _polish(ii, best, step)


def find_boards(gray: np.ndarray, min_px: int, min_score: float):
    """Return list of (score, x, y, width, height) for boards in a page image.

    The search runs on a downscaled copy (boards ~100 px across); each hit is
    then polished at full resolution, letting width and height differ."""
    f = max(1, int(min_px // 100))
    ii = cv2.integral(gray.astype(np.float64))
    if f > 1:
        small = cv2.resize(gray, (gray.shape[1] // f, gray.shape[0] // f), interpolation=cv2.INTER_AREA)
        hits = []
        for sc, x, y, s in _find_boards(small, min_px // f, min_score * 0.8):
            hits.append(_polish(ii, (_checker_score(ii, x * f, y * f, s * f), x * f, y * f, s * f), 2.0 * f))
    else:
        hits = _find_boards(gray, min_px, min_score)
    out = []
    for sc, x, y, s in hits:
        best = _polish_rect(ii, sc, x, y, s)
        if best[0] >= min_score and 0.85 < best[3] / best[4] < 1.15:
            out.append(best)
    # reading order: rows (boards whose tops are within half a board), then left to right
    out.sort(key=lambda t: t[2])
    rows = []
    for b in out:
        if rows and b[2] - rows[-1][0][2] < 0.5 * b[4]:
            rows[-1].append(b)
        else:
            rows.append([b])
    return [b for row in rows for b in sorted(row, key=lambda t: t[1])]


def _find_boards(gray: np.ndarray, min_px: int, min_score: float):
    ii = cv2.integral(gray.astype(np.float64))
    found = []
    for thr in (245, 200, 140):
        binimg = (gray < thr).astype(np.uint8) * 255
        # close tiny gaps so hatched/outlined boards become one blob
        binimg = cv2.morphologyEx(binimg, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
        contours, _ = cv2.findContours(binimg, cv2.RETR_LIST, cv2.CHAIN_APPROX_SIMPLE)
        for c in contours:
            x, y, w, h = cv2.boundingRect(c)
            if min(w, h) < min_px or not (0.8 < w / h < 1.25):
                continue
            if any(abs(x - fx) < 3 and abs(y - fy) < 3 and abs(w - fw) < 3 and abs(h - fh) < 3
                   for fx, fy, fw, fh in [f[4] for f in found]):
                continue
            sc, bx, by, bs = _refine(ii, x, y, w, h)
            if sc >= min_score:
                found.append((sc, bx, by, bs, (x, y, w, h)))
    # non-maximum suppression
    found.sort(key=lambda t: -t[0])
    kept = []
    for f in found:
        if all(_iou(f[1:4], k[1:4]) < 0.3 for k in kept):
            kept.append(f)
    kept = [k[:4] for k in kept]
    # reading order: top-to-bottom, left-to-right (rows grouped loosely)
    kept.sort(key=lambda t: (round(t[2] / (t[3] * 0.5)), t[1]))
    return kept


def _iou(a, b):
    ax, ay, as_ = a
    bx, by, bs = b
    ix = max(0.0, min(ax + as_, bx + bs) - max(ax, bx))
    iy = max(0.0, min(ay + as_, by + bs) - max(ay, by))
    inter = ix * iy
    return inter / (as_ * as_ + bs * bs - inter)


# --------------------------------------------------------------------------- #
# Piece recognition (fully automatic)
#
# 1. Each square's piece is cut out from its background (board frame lines
#    trimmed; on hatched squares the hatching is detected and ignored) and its
#    outline filled in. Squares with nothing left are empty.
# 2. Look-alike squares across the whole PDF are grouped. Each group's colour
#    is voted from how light its pieces are inside (white pieces are light
#    inside even when drawn with dark bands).
# 3. Black groups are matched to built-in reference piece sets; white groups to
#    this PDF's own black pieces (a font's white and black pieces share
#    outlines). Labels are chosen so every diagram obeys the rules: one king
#    per side, no pawn on the first/last rank.
# 4. Everything is re-checked against this PDF's own average image of each of
#    the 12 pieces, first per group, then square by square.
# 5. Pieces on hatched squares are the hardest to cut out (hatching that runs
#    up to a piece gets taken for part of it). In a PDF with enough diagrams
#    they are redrawn from only the ink darker than an empty hatched square
#    and relabelled where that redraw clearly looks like another piece; and a
#    diagram showing more of a piece than a side can have (three queens) gets
#    its least convincing one relabelled as a piece that side has room for.
# 6. Last, single pieces whose lightness inside is far nearer the other
#    colour's (for their piece type) are given that colour.
# --------------------------------------------------------------------------- #
N = 32                     # normalised piece image side
GROUP_SIM = 0.85           # similarity needed to group two squares
RULE_WEIGHT = 2.0          # cost of a diagram breaking a rule, in "squares"
REFINE_ROUNDS = 8
SOLID_LVL = 0.6            # darker than this share of the hatching's grey: a black body...
SOLID_MIN = 0.12           # ...and this share of the square: the piece is that body...
SOLID_BLOAT = 1.3          # ...if the outline found is this much bigger...
SOLID_HATCHY = 0.4         # ...and that much more is mostly like the empty square
SYN_MAX = 200000           # see-through samples kept per PDF (about 200 MB at most)
SYN_MIN = 20               # plain-square samples needed for a piece's prototype
SYN_BOARDS = 40            # boards needed before hatched squares are re-read
SYN_MARGIN = 0.03          # similarity gain needed to relabel a hatched-square piece
SYN_MIN_SIM = 0.45         # ...and the similarity its redraw must reach
EXCESS_GAP = 0.15          # how much worse a piece may look as the label that ends an excess
LIMIT_WEIGHT = 1.0        # cost of a side having more of a piece than it starts with
SIDE_MIN = 8              # group size needed before its colour is judged by where it stands...
SIDE_GAIN = 1.0           # ...and the gain in log-likelihood per piece the other colour must bring
PRIOR_IN_SCORES = 0.0     # ...also counted when first matching the reference sets
SQ_PRIOR_W = 0.3          # weight of _SQ_LOGP per square, against shape similarity
SWAP_GROUPS = 40          # largest groups tried in pairwise label swaps
SHAPE_SIM = 0.93           # pieces this alike in outline are the same piece (for colour)
COLOUR_GAP = 0.2           # lightness gap that separates black pieces from white
FLIP_MIN = 10              # pieces of each colour needed before single pieces are re-coloured...
FLIP_SHARE = 0.25          # ...if within this share of the gap from the other colour's typical lightness
DEHATCH_DELTA = 60         # hatch lines: up to this much lighter than the darkest
DEHATCH_LEN = 0.3          # ...and straight for this fraction of a square
BG_SHIFT = 4               # px searched when lining a square up with the empty one
BG_LP = 0.12               # blur (of the square) for the local-mean difference
BG_DIFF = 70               # brightness difference that is surely a piece...
BG_NOISE = 1.6             # ...or this many times an empty square's own difference
BG_OCC = 0.04              # fraction of a square that must differ for a piece
_UNICODE = dict(zip("KQRBNPkqrbnp", "\u2654\u2655\u2656\u2657\u2658\u2659\u265a\u265b\u265c\u265d\u265e\u265f"))


def square_crops(board_img: np.ndarray):
    """64 square images, row-major as seen on the page (a8..h1 when White is at the bottom)."""
    n = board_img.shape[0]
    cs = n / 8.0
    out = []
    for r in range(8):
        for c in range(8):
            y0, y1 = int(round(r * cs)), int(round((r + 1) * cs))
            x0, x1 = int(round(c * cs)), int(round((c + 1) * cs))
            out.append(board_img[y0:y1, x0:x1])
    return out


def silhouette(sq: np.ndarray) -> np.ndarray:
    """Boolean mask of the piece on a square (all False for an empty square)."""
    return piece_cutout(sq)[0]


def hatch_darkness(sq: np.ndarray, check=True):
    """Darkest level of the hatching on a textured square (2nd percentile of the
    ring just inside its border), or None for a plain square."""
    h, w = sq.shape
    b = max(2, int(0.06 * h)); k = max(2, int(0.06 * h))
    inner = sq[b:h - b, b:w - b]
    sides = [inner[:k], inner[-k:], inner[:, :k], inner[:, -k:]]
    if check and min((x < 200).mean() for x in sides) <= 0.12:
        return None
    return float(np.percentile(np.concatenate([x.ravel() for x in sides]), 2))


def _edge_band(h, w, b):
    e = b + max(2, int(0.06 * h))
    edge = np.zeros((h, w), bool)
    edge[b:e, b:w - b] = edge[h - e:h - b, b:w - b] = True
    edge[b:h - b, b:e] = edge[b:h - b, w - e:w - b] = True
    return edge


def board_hatch(crops):
    """(typical hatch darkness, which square colour is hatched) for a board whose
    squares of one colour are hatched or textured, else (None, None)."""
    par = _PARITY.ravel()
    hd = [hatch_darkness(sq) for sq in crops]
    for p in (True, False):
        d = [x for x, q in zip(hd, par) if q == p and x is not None]
        if len(d) >= 8:
            return float(np.median(d)), p
    return None, None


def piece_cutout(sq: np.ndarray, plain=False):
    """(mask of the piece, square image with any hatching erased), for a square
    judged on its own (see board_cutouts for boards with hatched squares).
    plain: the square is known to be untextured (the board's other colour is
    the hatched one), however much a big piece fills it."""
    h, w = sq.shape
    b = max(2, int(0.06 * h))                     # border band: frame / grid lines
    e = b + max(2, int(0.06 * h))                 # background sampled just inside it
    inner = sq[b:h - b, b:w - b]
    k = e - b
    sides = [inner[:k], inner[-k:], inner[:, :k], inner[:, -k:]]
    ring = np.concatenate([x.ravel() for x in sides])
    # textured square: ink all the way round (a big piece only reaches some sides)
    if not plain and min((x < 128).mean() for x in sides) > 0.12:
        return _silhouette_textured(sq, b)
    return _silhouette_plain(sq, b, float(np.median(ring))), sq


def _silhouette_plain(sq: np.ndarray, b: int, bg: float) -> np.ndarray:
    ink = (sq < min(bg - 60, 150)).astype(np.uint8)
    ink[:b] = ink[-b:] = 0
    ink[:, :b] = ink[:, -b:] = 0
    ink = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    return _fill(_central_blobs(ink))


def _central_blobs(mask: np.ndarray) -> np.ndarray:
    """Keep the connected blobs that reach the middle of the square."""
    h, w = mask.shape
    n, cc, st, _ = cv2.connectedComponentsWithStats(mask.astype(np.uint8), 8)
    keep = np.zeros(n, bool)
    for k in range(1, n):
        x, y, ww, hh, a = st[k]
        keep[k] = (a >= 4 and x < 0.7 * w and x + ww > 0.3 * w and y < 0.75 * h
                   and y + hh > 0.3 * h and max(ww, hh) > 0.25 * h)
    return keep[cc]


def _fill(mask: np.ndarray) -> np.ndarray:
    h, w = mask.shape
    ff = mask.astype(np.uint8) * 255
    cv2.floodFill(ff, np.zeros((h + 2, w + 2), np.uint8), (0, 0), 128)
    return ff != 128


def _shift(img, dx, dy):
    return cv2.warpAffine(img, np.float32([[1, 0, dx], [0, 1, dy]]), (img.shape[1], img.shape[0]),
                          borderMode=cv2.BORDER_REFLECT)


def _unshift(mask, dx, dy):
    """A mask made on a square moved by _shift(dx, dy), moved back."""
    return _shift(mask.astype(np.uint8), -dx, -dy) > 0


def board_cutouts(crops, syn=None):
    """(mask, image) for each of the 64 squares. On a board whose squares of one
    colour are hatched (or otherwise textured), an empty textured square is
    learned from the board itself (most of them are empty) and a piece is where
    a square clearly differs from it. If syn is a list, (square, box, image)
    is appended to it for each hatched square holding a piece, the image
    keeping only ink darker than the empty square (a piece without fill then
    looks as it does on a plain square)."""
    hatch, hatched = board_hatch(crops)
    par = _PARITY.ravel()
    out = [None] * 64
    if hatch is None:
        return [piece_cutout(sq) for sq in crops]
    idx = [i for i in range(64) if par[i] == hatched]
    h0 = int(round(np.median([crops[i].shape[0] for i in idx])))
    sqs = {i: cv2.resize(crops[i], (h0, h0)).astype(np.float32) for i in idx}
    b = max(2, int(0.06 * h0))
    edge = _edge_band(h0, h0, b)
    R = int(BG_SHIFT)
    shifts = [(dx, dy) for dx in range(-R, R + 1) for dy in range(-R, R + 1)]
    tmpl = np.median(np.stack(list(sqs.values())), 0)
    best = {i: (0, 0) for i in idx}
    for _ in range(2):
        for i in idx:
            errs = [np.abs(_shift(sqs[i], dx, dy)[edge] - tmpl[edge]).mean() for dx, dy in shifts]
            best[i] = shifts[int(np.argmin(errs))]
        tmpl = np.median(np.stack([_shift(sqs[i], *best[i]) for i in idx]), 0)
    dmaps = {i: cv2.blur(np.abs(_shift(sqs[i], *best[i]) - tmpl), (3, 3)) for i in idx}
    # where the hatch lines do not line up from square to square the pixel
    # difference is noisy; the local mean (over more than one hatch period)
    # still tells a white or black piece from the grey of empty hatching
    k = max(3, int(BG_LP * h0)) | 1
    lp_t = cv2.blur(tmpl, (k, k))
    lmaps = {i: np.abs(cv2.blur(_shift(sqs[i], *best[i]), (k, k)) - lp_t) for i in idx}
    # an empty square's own difference, measured on the squares that are
    # surely empty (least changed in local mean; on a busy board the median
    # square holds a piece)
    lp95 = {i: float(np.percentile(lmaps[i][b:-b, b:-b], 95)) for i in idx}
    lnoise = float(np.percentile(list(lp95.values()), 25))
    empties = [i for i in idx if lp95[i] <= max(2 * lnoise, 10.0)]
    noise = float(np.median([np.percentile(dmaps[i][b:-b, b:-b], 95) for i in empties]))
    thr = min(BG_DIFF, max(25.0, BG_NOISE * noise))
    lthr = max(25.0, BG_NOISE * lnoise)
    for i in range(64):
        if par[i] != hatched:
            out[i] = piece_cutout(crops[i], plain=True)
            continue
        # the pixel difference draws the piece best; the local-mean one (which
        # also takes in the white margin round a piece) only when that finds
        # nothing usable, e.g. hatch lines that don't line up between squares
        same = _unshift(dmaps[i] <= thr, *best[i])
        out[i] = _hatched_piece(crops[i], dmaps[i] > thr, h0, b, hatch, same)
        if not out[i][0].any():
            far = cv2.erode((lmaps[i] > lthr).astype(np.uint8), np.ones((k // 2 + 1, k // 2 + 1), np.uint8))
            out[i] = _hatched_piece(crops[i], (dmaps[i] > thr) | (far > 0), h0, b, hatch, same)
    if syn is not None:
        for i in idx:
            if out[i][0].mean() < 0.08:
                continue
            dark = np.clip(tmpl - _shift(sqs[i], *best[i]), 0, 255)
            dark = cv2.blur(_shift(dark, -best[i][0], -best[i][1]), (3, 3))
            ink = (dark > thr).astype(np.uint8)
            ink[:b] = ink[-b:] = 0
            ink[:, :b] = ink[:, -b:] = 0
            ink = _central_blobs(cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8)))
            ys, xs = np.where(ink)
            if len(ys) and np.ptp(ys) >= 0.4 * h0:
                syn.append((i, (ys.min(), ys.max() + 1, xs.min(), xs.max() + 1),
                            (255 - np.clip(dark * 255 / max(1.0, 255 - hatch), 0, 255)).astype(np.uint8)))
    return out


def _hatched_piece(sq, diff, h0, b, hatch, same=None):
    """(mask, image) of the piece on a hatched square, given where it differs
    from an empty one and where it is the same as one (both in the board's
    common square size h0)."""
    diff = diff.astype(np.uint8)
    diff[:b] = diff[-b:] = 0
    diff[:, :b] = diff[:, -b:] = 0
    diff = cv2.morphologyEx(diff, cv2.MORPH_OPEN, np.ones((3, 3), np.uint8))
    diff = cv2.morphologyEx(diff, cv2.MORPH_CLOSE, np.ones((5, 5), np.uint8))
    sil = _fill(_central_blobs(diff))
    h, w = sq.shape
    sil = cv2.resize(sil.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
    empty = (np.zeros_like(sil), sq)
    if sil.mean() < BG_OCC:                       # same as an empty square
        return empty
    # the outline is drawn better by erasing the hatch lines; keep what lies
    # near the difference found
    dh, clean = _silhouette_dehatch(sq, max(2, int(0.06 * h)), hatch)
    near = cv2.dilate(sil.astype(np.uint8), np.ones((7, 7), np.uint8)) > 0
    both = ((dh & near) | sil).astype(np.uint8)
    both = cv2.morphologyEx(both, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    r = max(1, int(round(0.04 * h)))             # trim stray hatch strokes
    both = cv2.morphologyEx(_fill(both).astype(np.uint8), cv2.MORPH_OPEN,
                            cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1)))
    sil = _fill(_central_blobs(both))
    # tighten to the piece's own ink once the hatching is erased
    ink = ((clean < min(200, hatch + DEHATCH_DELTA)) & sil).astype(np.uint8)
    tight = _fill(_central_blobs(cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))))
    # a solid (black) piece whose outline took in hatch strokes running right
    # up to it: its body is what survives an opening that wipes out the thin
    # hatch lines
    solid = cv2.morphologyEx(((sq < SOLID_LVL * hatch) & sil).astype(np.uint8), cv2.MORPH_OPEN,
                             cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (3, 3)))
    solid = _fill(_central_blobs(cv2.morphologyEx(solid, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))))
    if same is not None and solid.sum() >= SOLID_MIN * sil.size:
        extra = tight & ~(cv2.dilate(solid.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0)
        same = cv2.resize(same.astype(np.uint8), (w, h), interpolation=cv2.INTER_NEAREST) > 0
        if extra.sum() > (SOLID_BLOAT - 1) * solid.sum() and (extra & same).sum() > SOLID_HATCHY * extra.sum():
            sil = tight = solid
    if tight.sum() >= 0.5 * sil.sum():
        sil = tight
    ys, xs = np.where(sil)
    if not len(ys) or np.ptp(ys) < 0.4 * h or np.ptp(xs) < 0.25 * w:   # a sliver, not a piece
        return empty
    return sil, np.where(sil, clean, 255).astype(np.uint8)


def _silhouette_dehatch(sq: np.ndarray, b: int, hatch_dark: float):
    """Piece on a hatched square: erase the hatch lines (long straight runs in
    the hatching's direction) and read the piece from the ink that is left."""
    h, w = sq.shape
    lvl = min(200, hatch_dark + DEHATCH_DELTA)
    dark = (sq < lvl).astype(np.uint8)
    edge = _edge_band(h, w, b)
    L = max(5, int(round(DEHATCH_LEN * h)))
    kernels = [np.eye(L, dtype=np.uint8), np.eye(L, dtype=np.uint8)[::-1].copy(),
               np.ones((1, L), np.uint8), np.ones((L, 1), np.uint8)]
    hatch = np.zeros_like(dark)
    for k in kernels:
        op = cv2.morphologyEx(dark, cv2.MORPH_OPEN, k)
        if op[edge].sum() > 0.3 * max(1, dark[edge].sum()):
            hatch |= op
    raw = (sq < 128).astype(np.uint8)
    solid = cv2.distanceTransform(raw, cv2.DIST_L2, 3) > max(1.5, 0.03 * h)
    solid = cv2.dilate(solid.astype(np.uint8), np.ones((3, 3), np.uint8)) > 0
    hatch = cv2.dilate(hatch, np.ones((2, 2), np.uint8)) & ~solid
    clean = np.where(hatch > 0, 255, sq).astype(np.uint8)
    ink = ((clean < lvl) & (hatch == 0)).astype(np.uint8)
    ink[:b] = ink[-b:] = 0
    ink[:, :b] = ink[:, -b:] = 0
    ink = cv2.morphologyEx(ink, cv2.MORPH_OPEN, np.ones((2, 2), np.uint8))
    ink = cv2.morphologyEx(ink, cv2.MORPH_CLOSE, np.ones((3, 3), np.uint8))
    sil = _fill(_central_blobs(ink))
    return sil, clean


def _silhouette_textured(sq: np.ndarray, b: int) -> np.ndarray:
    """Piece on a hatched square: find the hatch direction(s) from the square's
    border area, erase long straight strokes in those directions (but not solid
    black fill), and treat what is left as the piece's outline."""
    h, w = sq.shape
    dark = (sq < 128).astype(np.uint8)
    ring = np.zeros_like(dark, bool)
    e = b + max(2, int(0.08 * h))
    ring[b:e, b:w - b] = ring[h - e:h - b, b:w - b] = True
    ring[b:h - b, b:e] = ring[b:h - b, w - e:w - b] = True
    L = max(5, int(0.3 * h))
    kernels = [np.ones((1, L), np.uint8), np.ones((L, 1), np.uint8),
               np.eye(L, dtype=np.uint8), np.eye(L, dtype=np.uint8)[::-1].copy()]
    texture = np.zeros_like(dark)
    for k in kernels:
        op = cv2.morphologyEx(dark, cv2.MORPH_OPEN, k)
        if op[ring].sum() > 0.4 * max(1, dark[ring].sum()):
            texture |= op
    # solid black areas (black pieces) are not texture
    solid = cv2.distanceTransform(dark, cv2.DIST_L2, 3) > 0.035 * h
    solid = cv2.dilate(solid.astype(np.uint8), np.ones((5, 5), np.uint8))
    texture &= 1 - solid
    # the piece is where the hatching is missing (its fill covers the lines)
    k = max(3, int(0.15 * h)) | 1
    density = cv2.blur(texture.astype(np.float32), (k, k))
    expected = density[ring].mean()
    if expected <= 0:
        return np.zeros_like(dark, bool), sq
    absent = (density < 0.3 * expected).astype(np.uint8)
    absent[:e] = absent[-e:] = 0                  # border area is the reference
    absent[:, :e] = absent[:, -e:] = 0
    absent = _central_blobs(absent).astype(np.uint8)
    r = max(1, int(round(0.06 * h)))
    grown = cv2.dilate(absent, cv2.getStructuringElement(cv2.MORPH_ELLIPSE, (2 * r + 1, 2 * r + 1)))
    clean = np.where(texture > 0, 255, sq).astype(np.uint8)
    return _fill(grown > 0), clean


def _normalise(img: np.ndarray, box) -> np.ndarray:
    y0, y1, x0, x1 = box
    g = img[y0:y1, x0:x1]
    h, w = g.shape
    S = max(h, w)
    pad = np.full((S, S), 255 if img.dtype == np.uint8 else 0, img.dtype)
    pad[(S - h) // 2:(S - h) // 2 + h, (S - w) // 2:(S - w) // 2 + w] = g
    return cv2.resize(pad, (N, N), interpolation=cv2.INTER_AREA).astype(np.float32).ravel()


def piece_features(sq: np.ndarray):
    """(gray image of the piece on white, silhouette mask), both NxN, or None if empty."""
    sil = silhouette(sq)
    if sil.mean() < 0.08:
        return None
    ys, xs = np.where(sil)
    box = (ys.min(), ys.max() + 1, xs.min(), xs.max() + 1)
    gray = _normalise(np.where(sil, sq, 255).astype(np.uint8), box)
    mask = _normalise(sil.astype(np.float32), box)
    return gray, mask


def _unit(V):
    V = V - V.mean(-1, keepdims=True)
    return V / (np.linalg.norm(V, axis=-1, keepdims=True) + 1e-6)


# Unicode chess fonts drawn as extra reference sets, besides python-chess's
# own pieces (every one that exists is used; set PDF2FEN_FONTS to a list of
# .ttf files to choose them yourself).
REF_FONTS = [os.path.join(os.environ.get("WINDIR", r"C:\Windows"), "Fonts", "seguisym.ttf"),
             "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf", "/System/Library/Fonts/Apple Symbols.ttf"]


def _render_reference(sym: str, style: str):
    if style == "svg":
        if chess is None:
            return None
        svg = chess.svg.piece(chess.Piece.from_symbol(sym), size=64)
        pix = fitz.open(stream=svg.encode(), filetype="svg")[0].get_pixmap(alpha=True)
        a = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.w, 4).astype(np.float32)
        g = a[..., :3].mean(2) * a[..., 3] / 255 + 255 * (1 - a[..., 3] / 255)
        return g.astype(np.uint8)
    if not os.path.exists(style):
        return None
    doc = fitz.open()
    pg = doc.new_page(width=64, height=64)
    pg.insert_font(fontname="F0", fontfile=style)
    pg.insert_text((5, 52), _UNICODE[sym], fontname="F0", fontsize=54)
    pix = pg.get_pixmap(colorspace=fitz.csGRAY)
    return np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.stride)[:, :pix.w].copy()


def reference_pieces():
    """Reference (label, gray, mask) from python-chess's pieces and any Unicode chess font."""
    fonts = REF_FONTS
    if os.environ.get("PDF2FEN_FONTS"):
        fonts = os.environ["PDF2FEN_FONTS"].split(os.pathsep)
    styles = ["svg"] + fonts
    out = []
    for style in styles:
        for sym in PIECE_LABELS:
            img = _render_reference(sym, style)
            if img is None:
                break
            f = piece_features(cv2.copyMakeBorder(img, 4, 4, 4, 4, cv2.BORDER_CONSTANT, value=255))
            if f:
                out.append((sym, f[0], f[1]))
    return out


def _group(Vu: np.ndarray, thr: float):
    """Greedy grouping of unit vectors by cosine similarity; list of index arrays."""
    groups, remaining = [], np.arange(len(Vu))
    while len(remaining):
        take = Vu[remaining] @ Vu[remaining[0]] >= thr
        take[0] = True                      # the seed always joins (even a blank vector)
        groups.append(remaining[take])
        remaining = remaining[~take]
    return groups


def _solve(groups, scores, labels, board_of, on_back_rank, n_boards, prior=None,
           self_proto=False, pawns_only_ok=False):
    """Pick a label per group: best score, minus a cost for each diagram that has
    a king count other than 1 (unless it shows only pawns) or a pawn on its back rank, and a smaller one for
    more of a piece than a side starts with (coordinate descent)."""
    kings = [i for i, l in enumerate(labels) if l in "Kk"]
    pawns = [i for i, l in enumerate(labels) if l in "Pp"]
    others = [(i, _LIMIT[l.upper()]) for i, l in enumerate(labels) if l not in "Kk"]
    cur = scores.argmax(1)
    kcount = np.zeros((len(labels), n_boards), int)
    backp = np.zeros(n_boards, int)

    def apply(gi, li, sign):
        idx = groups[gi]
        np.add.at(kcount[li], board_of[idx], sign)
        if li in pawns:
            np.add.at(backp, board_of[idx[on_back_rank[idx]]], sign)

    for gi, li in enumerate(cur):
        apply(gi, li, 1)
    boards_of = [np.unique(board_of[g]) for g in groups]

    def cost(bs):
        bad = (backp[bs] > 0).astype(int)
        # A board of pawns only (a pawn-structure diagram) needs no kings.
        pieces = sum(kcount[li, bs] for li in range(len(labels)) if li not in pawns)
        for k in kings:
            bad += (kcount[k, bs] != 1) & ((pieces > 0) | (not pawns_only_ok))
        extra = sum((kcount[li, bs] > lim).sum() for li, lim in others)
        return bad.sum() * RULE_WEIGHT + extra * LIMIT_WEIGHT

    def descend():
        for _ in range(50):
            changed = False
            for gi in range(len(groups)):
                bs, old = boards_of[gi], cur[gi]
                best_li, best = old, scores[gi, old] - cost(bs)
                for li in range(len(labels)):
                    if li != old:
                        apply(gi, old, -1); apply(gi, li, 1)
                        sc = scores[gi, li] - cost(bs)
                        apply(gi, li, -1); apply(gi, old, 1)
                        if sc > best + 1e-9:
                            best_li, best = li, sc
                if best_li != old:
                    apply(gi, old, -1); apply(gi, best_li, 1)
                    cur[gi] = best_li
                    changed = True
            if not changed:
                break

    # one group at a time can't swap two big groups' labels (e.g. a font's
    # king and queen read the wrong way round: each half-swap breaks the
    # one-king rule on every diagram), so also try swapping pairs
    big = sorted(range(len(groups)), key=lambda g: -len(groups[g]))[:SWAP_GROUPS]
    for _ in range(10):
        descend()
        swapped = False
        for a in range(len(big)):
            for c in range(a + 1, len(big)):
                ga, gc = big[a], big[c]
                la, lc = cur[ga], cur[gc]
                if la == lc:
                    continue
                bs = np.union1d(boards_of[ga], boards_of[gc])
                before = scores[ga, la] + scores[gc, lc] - cost(bs)
                apply(ga, la, -1); apply(gc, lc, -1); apply(ga, lc, 1); apply(gc, la, 1)
                after = scores[ga, lc] + scores[gc, la] - cost(bs)
                if after > before + 1e-9:
                    cur[ga], cur[gc] = lc, la
                    swapped = True
                else:
                    apply(ga, lc, -1); apply(gc, la, -1); apply(ga, la, 1); apply(gc, lc, 1)
        # ...or every group of one label with every group of another, judged
        # also by where the pieces stand (prior)
        allb = np.arange(n_boards)
        for a in range(len(labels)):
            for c in range(a + 1, len(labels)):
                ga = [g for g in range(len(groups)) if cur[g] == a]
                gc = [g for g in range(len(groups)) if cur[g] == c]
                if not ga or not gc:
                    continue
                # with scores against this PDF's own average of each label,
                # swapping two labels outright swaps their averages too, so
                # the shapes match as well as before: only the rules and
                # where the pieces stand can tell
                sa = (lambda g, l: 0.0) if self_proto else (lambda g, l: scores[g, l])
                pa = (lambda g, l: 0.0) if prior is None else (lambda g, l: prior[g, l])
                before = (sum(sa(g, a) + pa(g, a) for g in ga) + sum(sa(g, c) + pa(g, c) for g in gc)
                          - cost(allb))
                for g in ga: apply(g, a, -1); apply(g, c, 1)
                for g in gc: apply(g, c, -1); apply(g, a, 1)
                after = (sum(sa(g, c) + pa(g, c) for g in ga) + sum(sa(g, a) + pa(g, a) for g in gc)
                         - cost(allb))
                if after > before + 1e-9:
                    for g in ga: cur[g] = c
                    for g in gc: cur[g] = a
                    swapped = True
                else:
                    for g in ga: apply(g, c, -1); apply(g, a, 1)
                    for g in gc: apply(g, a, -1); apply(g, c, 1)
        if not swapped:
            break
    return [labels[li] for li in cur]


def _interior_light(sq: np.ndarray, sil: np.ndarray) -> float:
    """Middle brightness inside the piece, outline peeled off: white pieces are
    light inside even when drawn with dark bands, black pieces are dark."""
    region = sil.astype(np.uint8)
    pts = cv2.findNonZero(region)
    if pts is not None:
        hull = np.zeros_like(region)
        cv2.fillConvexPoly(hull, cv2.convexHull(pts), 1)
        if hull.sum() > 1.5 * region.sum():       # outline wasn't closed, so not filled in
            region = hull
    k = max(3, int(round(sq.shape[0] * 0.15)) | 1)
    inner = cv2.erode(region, np.ones((k, k), np.uint8)).astype(bool)
    if inner.sum() < 8:
        inner = sil
    return float(sq[inner].mean()) / 255.0


def recognise(boards):
    """Fill in b.labels (64 per board) for every board."""
    n = len(boards)
    G, M, med, occ = [], [], [], []
    S_src, S_G = [], []
    for k, b in enumerate(boards):
        crops = square_crops(b.img)
        syn = [] if len(S_src) < SYN_MAX else None
        cuts = board_cutouts(crops, syn)
        for i, box, img in syn or []:
            S_src.append(64 * k + i)
            S_G.append(_normalise(img, box).astype(np.float16))
        for i, (sil, sq) in enumerate(cuts):
            if sil.mean() < 0.08:
                occ.append(False); med.append(1.0)
                G.append(np.zeros(N * N, np.float32)); M.append(np.zeros(N * N, np.float32))
                continue
            ys, xs = np.where(sil)
            box = (ys.min(), ys.max() + 1, xs.min(), xs.max() + 1)
            G.append(_normalise(np.where(sil, sq, 255).astype(np.uint8), box))
            M.append(_normalise(sil.astype(np.float32), box))
            med.append(_interior_light(sq, sil))
            occ.append(True)
    G, M, med, occ = np.array(G), np.array(M), np.array(med), np.array(occ)
    labels = np.full(len(occ), ".", "<U1")
    if occ.any():
        Gu, Mu = _unit(G), _unit(M)
        board_of = np.arange(len(occ)) // 64
        sq_no = np.arange(len(occ)) % 64
        back = (sq_no < 8) | (sq_no >= 56)
        labels = _label_pieces(Gu, Mu, med, occ, board_of, back, n)
        if S_src and n >= SYN_BOARDS:
            labels = _resee_hatched(labels, Gu, np.array(S_src), _unit(np.array(S_G, np.float32)))
        plain = np.ones(len(labels), bool)
        plain[S_src] = False
        labels = _fix_excess(labels, Gu, plain, board_of)
    for k, b in enumerate(boards):
        b.labels = list(labels[k * 64:(k + 1) * 64])


def _resee_hatched(labels, Gu, src, SG):
    """A white piece drawn without fill shows the hatching through it, and its
    cut-out can look like another piece. Drawn from only the ink darker than
    an empty hatched square (SG, for squares src) it looks as on a plain
    square: a hatched-square piece much more like another piece's plain-square
    look that way is relabelled (same colour; kings are left alone)."""
    labels = labels.copy()
    plain = np.ones(len(labels), bool); plain[src] = False
    proto = {l: _unit(Gu[plain & (labels == l)].mean(0)) for l in PIECE_LABELS
             if (plain & (labels == l)).sum() >= SYN_MIN}
    new = labels.copy()
    for j, g in zip(src, SG):
        c = labels[j]
        if c == "." or c in "Kk" or c not in proto:
            continue
        cands = [(float(g @ p), l) for l, p in proto.items()
                 if l not in "Kk" and l.islower() == c.islower()]
        s, l = max(cands)
        # the redraw must match its new label well, and better than the
        # piece's own cut-out matched its old one (else the redraw is noise)
        if (l != c and s > float(g @ proto[c]) + SYN_MARGIN and s > SYN_MIN_SIM
                and s > float(Gu[j] @ proto[c])):
            new[j] = l
    return new


def _fix_excess(labels, Gu, plain, board_of):
    """A badly cut-out piece (a white pawn on a hatched square) can share a
    look-alike group with another piece and be read as it: a diagram then
    shows more of that piece than a side can have (three queens). Judged
    against this PDF's plain-square look of each piece, the one of them that
    looks most like a piece its side still has room for is relabelled as that
    piece, if it looks nearly as much like it (kings are left alone)."""
    labels = labels.copy()
    proto = {}
    for l in PIECE_LABELS:
        m = (labels == l) & plain
        if m.sum() < SYN_MIN:
            m = labels == l
        if m.sum() >= 3:
            proto[l] = _unit(Gu[m].mean(0))
    n = board_of.max() + 1 if len(board_of) else 0
    for l in PIECE_LABELS:
        if l in "Kk" or l not in proto:
            continue
        count = {x: np.bincount(board_of[labels == x], minlength=n) for x in PIECE_LABELS}
        alts = [a for a in proto if a not in "Kk" and a != l and a.islower() == l.islower()]
        for bi in np.where(count[l] > _LIMIT[l.upper()])[0]:
            for _ in range(count[l][bi] - _LIMIT[l.upper()]):
                idx = np.where((board_of == bi) & (labels == l))[0]
                best = None
                for k in idx:
                    for a in alts:
                        if (labels[board_of == bi] == a).sum() >= _LIMIT[a.upper()]:
                            continue
                        if a in "Pp" and k % 64 // 8 in (0, 7):   # no pawn on the first/last rank
                            continue
                        gap = float(Gu[k] @ proto[l] - Gu[k] @ proto[a])
                        if gap < EXCESS_GAP and (best is None or gap < best[0]):
                            best = (gap, k, a)
                if best is None:
                    break
                labels[best[1]] = best[2]
    return labels


def _two_way(values, weights=None):
    """Threshold splitting values into a darker and a lighter cluster (weighted
    Otsu), or None when the two clusters' means are less than COLOUR_GAP apart."""
    v = np.asarray(values, float)
    w = np.ones_like(v) if weights is None else np.asarray(weights, float)
    o = np.argsort(v); v, w = v[o], w[o]
    best, thr = 0.0, None
    for k in range(1, len(v)):
        if v[k] - v[k - 1] < 1e-9:
            continue
        w0, w1 = w[:k].sum(), w[k:].sum()
        m0, m1 = (v[:k] * w[:k]).sum() / w0, (v[k:] * w[k:]).sum() / w1
        score = w0 * w1 * (m1 - m0) ** 2
        if score > best and m1 - m0 >= COLOUR_GAP:
            best, thr = score, (v[k - 1] + v[k]) / 2
    return thr


def _colour_groups(Gu, Mu, light, sel):
    """Look-alike groups and whether each is black. A piece's colour isn't
    readable on its own (black pieces drawn with white bands, white pieces with
    thick black bands), so it is judged against pieces of the same outline:
    among those, the clearly darker ones are black."""
    groups = []
    for g in _group(Gu[sel], GROUP_SIM):
        g = sel[g]
        t = _two_way(light[g])
        if t is not None and min((light[g] < t).mean(), (light[g] >= t).mean()) >= 0.1:
            groups += [g[light[g] < t], g[light[g] >= t]]
        else:
            groups.append(g)
    glight = np.array([light[g].mean() for g in groups])
    black = glight < 0.5
    fam_masks = _unit(np.array([Mu[g].mean(0) for g in groups]))
    for fam in _group(fam_masks, SHAPE_SIM):
        t = _two_way(glight[fam], [len(groups[j]) for j in fam])
        if t is not None:
            black[fam] = glight[fam] < t
    return groups, black


def _sq_prior(groups, labels, sq_no):
    """Per group and label: how well the group's squares suit that piece.
    Only used to decide whether to swap two labels across the whole PDF; a
    single square is judged on its shape."""
    rows = [_SQ_LOGP[PIECE_LABELS.index(l)] for l in labels]
    return np.array([[SQ_PRIOR_W * r[sq_no[g]].sum() for r in rows] for g in groups])


def _label_pieces(Gu, Mu, light, occ, board_of, back, n):
    labels = np.full(len(occ), ".", "<U1")
    sel = np.where(occ)[0]
    sq_no = np.arange(len(occ)) % 64

    groups, black = _colour_groups(Gu, Mu, light, sel)
    colour_of = np.zeros(len(occ), bool)
    for g, bl in zip(groups, black):
        colour_of[g] = bl

    refs = reference_pieces()
    RL = np.array([r[0] for r in refs])
    RG = _unit(np.array([r[1] for r in refs]))
    RM = _unit(np.array([r[2] for r in refs]))

    # 1. black groups: match against the reference piece sets
    gb = [g for g, bl in zip(groups, black) if bl]
    lab_b = list("kqrbnp")
    if gb:
        scores = np.array([[(Gu[g] @ RG[RL == l].T).max(1).sum() for l in lab_b] for g in gb])
        for g, l in zip(gb, _solve(gb, scores + PRIOR_IN_SCORES * _sq_prior(gb, lab_b, sq_no), lab_b, board_of, back, n,
                                   _sq_prior(gb, lab_b, sq_no))):
            labels[g] = l

    # 2. white groups: match outlines against this PDF's own black pieces
    gw = [g for g, bl in zip(groups, black) if not bl]
    lab_w = list("KQRBNP")
    if gw:
        proto = []
        for l in lab_w:
            mine = Mu[labels == l.lower()]
            proto.append(_unit(mine.mean(0)) if len(mine) >= 3 else _unit(RM[RL == l].mean(0)))
        proto = np.array(proto)
        scores = np.array([(Mu[g] @ proto.T).sum(0) for g in gw])
        for g, l in zip(gw, _solve(gw, scores + PRIOR_IN_SCORES * _sq_prior(gw, lab_w, sq_no), lab_w, board_of, back, n,
                                   _sq_prior(gw, lab_w, sq_no))):
            labels[g] = l

    # 3. refinement: re-score against this PDF's own average image of each
    #    piece (colour stays as voted), finishing with every square on its own
    is_lower = np.array([l.islower() for l in PIECE_LABELS])
    cur_groups = groups
    for _ in range(REFINE_ROUNDS):
        proto = np.array([_unit(Gu[labels == l].mean(0)) if (labels == l).any()
                          else np.zeros(Gu.shape[1], np.float32) for l in PIECE_LABELS])
        S = Gu @ proto.T
        S[np.ix_(colour_of, ~is_lower)] -= 10.0
        S[np.ix_(occ & ~colour_of, is_lower)] -= 10.0
        scores = np.array([S[g].sum(0) for g in cur_groups])
        new = labels.copy()
        for g, l in zip(cur_groups, _solve(cur_groups, scores, list(PIECE_LABELS), board_of, back, n,
                                           _sq_prior(cur_groups, list(PIECE_LABELS), sq_no),
                                           pawns_only_ok=True)):
            new[g] = l
        if (new == labels).all():
            if len(cur_groups) == len(sel):
                break
            cur_groups = [np.array([i]) for i in sel]
        labels = new
    labels = _fix_colours(_swap_sides(labels, groups, sq_no), groups, board_of, n, Gu)
    return _fix_piece_colours(labels, np.asarray(light))


def _fix_piece_colours(labels, light):
    """A piece can land in a look-alike group of the other colour (a black
    bishop whose cut-out caught some hatching). Among the pieces read as one
    type, if white and black ones clearly differ in how light they are inside,
    one that is far nearer the other colour's lightness gets that colour
    (kings are left to the one-king rule)."""
    labels = labels.copy()
    for t in "QRBNP":
        w, b = labels == t, labels == t.lower()
        if w.sum() < FLIP_MIN or b.sum() < FLIP_MIN:
            continue
        mw, mb = float(np.median(light[w])), float(np.median(light[b]))
        gap = mw - mb
        if gap < COLOUR_GAP:
            continue
        to_b = w & (light < mb + FLIP_SHARE * gap)
        to_w = b & (light > mw - FLIP_SHARE * gap)
        labels[to_b], labels[to_w] = t.lower(), t
    return labels


def _swap_sides(labels, groups, sq_no):
    """A font can draw one piece so that its white ones look black and its black
    ones white (e.g. a white queen with a thick dark band). Black's pieces
    mostly stand on Black's side: a look-alike group whose pieces would stand
    far more typically as the other colour gets that colour, unless that
    leaves fewer boards with one king a side."""
    labels = labels.copy()
    for g in groups:
        ls, cs = np.unique(labels[g], return_counts=True)
        l = ls[cs.argmax()]
        if l == "." or len(g) < SIDE_MIN:
            continue
        m = g[labels[g] == l]
        gain = (_SQ_LOGP[PIECE_LABELS.index(l.swapcase())][sq_no[m]]
                - _SQ_LOGP[PIECE_LABELS.index(l)][sq_no[m]]).mean()
        if gain > SIDE_GAIN:
            flipped = labels.copy()
            flipped[m] = l.swapcase()
            if _kings_ok(flipped) >= _kings_ok(labels):
                labels = flipped
    return labels


def _kings_ok(labels):
    """How many boards (64 squares each) have exactly one king of each colour."""
    b = labels.reshape(-1, 64)
    return int((((b == "K").sum(1) == 1) & ((b == "k").sum(1) == 1)).sum())


# How often each piece stands on each square: log P(square | piece) x10 as
# int8, square 0 = a8, pieces in PIECE_LABELS order, measured over ~25000
# diagrams. A font's pieces can be read as the wrong type book-wide (king for
# queen, pawn for bishop...) in a way the rules can't see; where they stand
# settles which is which.
_SQ_LOGP = np.frombuffer(__import__("base64").b64decode(
    "zcfMzM3Oy8zIzc7Kys/Gy87Oz8zQ0c3NzMvQzMrOzczNy8/QzM/P0MnO0NDR0tLUz87R0dTV29rW29/W69nz5c/Lz8zLz8rO0dHNzNHU0dLQztHS09PR2M7P0dTS09Pc1s/X19bX2dfP2Nfc19vY1czV4uDk1s/T0NHT7tPP0NDMx8vMysfIy8/TzMzNzs3MyMbKzMzJx8jJysvLzcrMz8vHyczNzMfLycnMzczP0M/Ky83Rz87Mx/HY3ufl69nrx8jKysnMycXIx8vK0c/Gz8rLzs/Q0MrVytjM09bN3czOyuLU1d7N1NLc0enf09fPz93Z2NzO4M3J1O3KzuXMx8jJycrNy8nAxMzO09HRx8XMzdLS1dPRzMvX0tzf2dvPzMzX3NzV0c7S2evS1O7VzMXJzt/azs3MvefHzcvM3MGRkZGRkZGRkcDCwcTCxcK9w8PGycfKx8PKy87U2s/MytTS2eLc1dPT2dje0tvV3Nvp6d/R0unp6ZGRkZGRkZGR19jb0u3b8uXOzc/T1tXc28zH0NTX09LUzs3O2dnR0NPNzNHV2s7P0MfHytDLy8bGxb3GxsvDwsXNxMTFx8THzczS0/PW0MzLztLj3ePNzczR3dXa09vR0N3M1d3W0dLTz8zM0c/QztvPzs7My83N1NHTzNDL08fP0cfLyMvMzsvz2+Dk4+3a7c/MztHP0M3Lx8bIyMrKy8zJwsXKx8THxMfGxsnLw8PFw8XGyMPIvcPLzczKycfIxsXByMnIxsDFysvwzdDpysrL5c/g6cvhytTW19/b19DNy87c1NLWzsvL1cvUzsjXy8nGxsbKzsbPx8nCwMTHxsnGx8TExMTHxsfpzNHU0+HGx83P5t7Mz8vR4evR0u3WztXK1t7Y18zZy9XS19jV18vJxczMzM3Kxr/ExsfMzMbBxcLBxMXFw8KRkZGRkZGRkejn3tTX6ejp3tzc2+PW3t3T19ze2dTR0snP09LQzcvKxMXJx8fIxsPAw7/Aw8C/wZGRkZGRkZGR"), np.int8).reshape(12, 64).astype(np.float32) / 10


_LIMIT = {"K": 1, "Q": 1, "R": 2, "B": 2, "N": 2, "P": 8}


def _fix_colours(labels, groups, board_of, n, Gu):
    """Some fonts draw a white piece almost solid black (or the reverse). If a
    whole look-alike group gives most of its diagrams more of a piece than one
    side can normally have (two queens, nine pawns...) while the other side is
    short of it, the group's colour is flipped."""
    count = {l: np.bincount(board_of[labels == l], minlength=n) for l in PIECE_LABELS}

    def excess(l, c):
        return np.maximum(0, c - _LIMIT[l.upper()])

    for _ in range(3):
        changed = False
        for g in groups:
            ls, cs = np.unique(labels[g], return_counts=True)
            l = ls[cs.argmax()]
            if l == "." or l in "Kk":
                continue
            m = g[labels[g] == l]
            o = l.swapcase()
            add = np.bincount(board_of[m], minlength=n)
            bs = np.unique(board_of[m])
            before = excess(l, count[l][bs]) + excess(o, count[o][bs])
            after = excess(l, count[l][bs] - add[bs]) + excess(o, count[o][bs] + add[bs])
            better, worse = (after < before).mean(), (after > before).mean()
            if better >= 0.5 and worse <= 0.1:
                labels[m] = o
                count[l] -= add; count[o] += add
                changed = True
        if not changed:
            break
    # then single squares: a diagram with too many of a piece on one side and
    # too few on the other gets its most other-coloured-looking one flipped
    for l in PIECE_LABELS:
        o = l.swapcase()
        if l in "Kk" or (labels == o).sum() < 3 or (labels == l).sum() < 3:
            continue
        pl, po = _unit(Gu[labels == l].mean(0)), _unit(Gu[labels == o].mean(0))
        for bi in np.where((count[l] > _LIMIT[l.upper()]) & (count[o] < _LIMIT[l.upper()]))[0]:
            idx = np.where((board_of == bi) & (labels == l))[0]
            k = idx[np.argmax(Gu[idx] @ po - Gu[idx] @ pl)]
            labels[k] = o
            count[l][bi] -= 1; count[o][bi] += 1
    return labels


def marker_to_move(gray: np.ndarray, x, y, s, sy=None):
    """Side-to-move marker next to the board (a small box: filled = Black, empty = White)."""
    cs = s / 8.0
    s_y = sy or s
    H, W = gray.shape
    for x0, x1 in ((x - 1.2 * cs, x - 0.05 * cs), (x + s + 0.05 * cs, x + s + 1.2 * cs)):
        x0, x1 = int(max(0, x0)), int(min(W, x1))
        y0, y1 = int(max(0, y - 0.1 * cs)), int(min(H, y + s_y + 0.1 * cs))
        if x1 - x0 < 4:
            continue
        reg = gray[y0:y1, x0:x1]
        ink = (reg < 128).astype(np.uint8)
        n, cc, st, _ = cv2.connectedComponentsWithStats(ink, 8)
        for k in range(1, n):
            bx, by, bw, bh, a = st[k]
            if not (0.2 * cs <= bw <= 0.8 * cs and 0.8 < bw / bh < 1.25):
                continue
            box = ink[by:by + bh, bx:bx + bw]
            i = 2 if min(bw, bh) > 10 else 0     # a little inside: edges may be soft
            edge = np.concatenate([box[i], box[-1 - i], box[:, i], box[:, -1 - i]]).mean()
            if edge < 0.85:                      # not a square box (e.g. a digit)
                continue
            fill = box[bh // 4:3 * bh // 4, bw // 4:3 * bw // 4].mean()
            return "b" if fill > 0.6 else "w" if fill < 0.25 else None
    return None


# --------------------------------------------------------------------------- #
# FEN assembly
# --------------------------------------------------------------------------- #
def to_fen(labels, to_move="w", flipped=False):
    grid = [labels[r * 8:(r + 1) * 8] for r in range(8)]
    if flipped:
        grid = [row[::-1] for row in grid[::-1]]
    rows = []
    for row in grid:
        out, empty = "", 0
        for ch in row:
            if ch == ".":
                empty += 1
            else:
                if empty:
                    out += str(empty)
                    empty = 0
                out += ch
        if empty:
            out += str(empty)
        rows.append(out)
    placement = "/".join(rows)
    castle = ""
    g = {(r, c): grid[r][c] for r in range(8) for c in range(8)}
    if g[(7, 4)] == "K":
        castle += "K" if g[(7, 7)] == "R" else ""
        castle += "Q" if g[(7, 0)] == "R" else ""
    if g[(0, 4)] == "k":
        castle += "k" if g[(0, 7)] == "r" else ""
        castle += "q" if g[(0, 0)] == "r" else ""
    return f"{placement} {to_move} {castle or '-'} - 0 1"


def fen_status(fen):
    if "?" in fen:
        return "incomplete"
    if chess is None:
        return ""
    try:
        b = chess.Board(fen)
    except ValueError:
        return "bad"
    if not b.is_valid():
        return "illegal"
    if b.is_checkmate():
        return "checkmate"        # e.g. a solution diagram showing the final position
    if b.is_stalemate():
        return "stalemate"
    return "ok"


_BLACK_RE = re.compile(r"black\s+to\s+(move|play)|\bblack\s+moves\b|\(\s*b\s*\)|\.\.\.\s*\?", re.I)
_WHITE_RE = re.compile(r"white\s+to\s+(move|play)|\bwhite\s+moves\b", re.I)


def side_to_move(page, rect):
    """Look for 'White/Black to move' in the text just below or above the diagram."""
    x0, y0, x1, y1 = rect
    h = y1 - y0
    for area in (fitz.Rect(x0 - 10, y1, x1 + 10, y1 + 0.35 * h),
                 fitz.Rect(x0 - 10, y0 - 0.2 * h, x1 + 10, y0)):
        text = page.get_text("text", clip=area)
        black, white = _BLACK_RE.search(text), _WHITE_RE.search(text)
        if black and not white:
            return "b"
        if white and not black:
            return "w"
    return None


# --------------------------------------------------------------------------- #
# Main
# --------------------------------------------------------------------------- #
def parse_pages(spec, n):
    if not spec:
        return list(range(n))
    pages = set()
    for part in spec.split(","):
        if "-" in part:
            a, b = part.split("-")
            pages.update(range(int(a) - 1, min(int(b), n)))
        else:
            pages.add(int(part) - 1)
    return sorted(p for p in pages if 0 <= p < n)


def scan_pages(pdf_path, pages, dpi, min_px):
    """Find boards on the given pages (runs in a worker process)."""
    doc = fitz.open(pdf_path)
    scale = dpi / 72.0
    found = []
    for pno in pages:
        page = doc[pno]
        pix = page.get_pixmap(dpi=dpi, colorspace=fitz.csGRAY, alpha=False)
        gray = np.frombuffer(pix.samples, np.uint8).reshape(pix.h, pix.stride)[:, :pix.w]
        for k, (sc, x, y, w, h) in enumerate(find_boards(gray, min_px, 2.5), 1):
            if x < -1 or y < -1 or x + w > gray.shape[1] + 1 or y + h > gray.shape[0] + 1:
                continue
            # cut out the board at sub-pixel precision and make it square
            S = int(round(max(w, h)))
            M = np.float32([[w / S, 0, x], [0, h / S, y]])
            crop = cv2.warpAffine(gray, M, (S, S), flags=cv2.INTER_AREA | cv2.WARP_INVERSE_MAP,
                                  borderValue=255)
            b = Board(pno + 1, k, x, y, w, sc, scale, crop, sy=h)
            b.to_move = marker_to_move(gray, x, y, w, h) or side_to_move(page, b.pdf_rect)
            found.append(b)
    return found


def main(argv=None):
    ap = argparse.ArgumentParser(description="Convert chess diagrams in a PDF to FEN.")
    ap.add_argument("pdf")
    ap.add_argument("-o", "--out", help="output file: .txt = one FEN per line, .epd = Woodpecker Trainer import "
                         "(labelled, bad diagrams commented out), otherwise CSV")
    ap.add_argument("--pages", help="page selection, e.g. 1-20,25")
    ap.add_argument("--dpi", type=int, default=200, help="render resolution (default 200)")
    ap.add_argument("--min-size", type=float, default=0.9,
                    help="smallest board side in inches (default 0.9)")
    ap.add_argument("--flipped", action="store_true", help="diagrams are shown from Black's side")
    ap.add_argument("--crops", help="save each detected board as a PNG in this folder")
    ap.add_argument("--jobs", type=int, default=max(1, min(8, (os.cpu_count() or 2) // 2)),
                    help="pages scanned in parallel (default: half the CPUs, max 8)")
    args = ap.parse_args(argv)

    n_pages = len(fitz.open(args.pdf))
    pages = parse_pages(args.pages, n_pages)
    min_px = int(args.min_size * args.dpi)

    # ---- 1. find boards ---------------------------------------------------
    chunks = [pages[i:i + 10] for i in range(0, len(pages), 10)]
    boards: list[Board] = []
    done = 0
    if args.jobs > 1 and len(chunks) > 1:
        from concurrent.futures import ProcessPoolExecutor
        with ProcessPoolExecutor(args.jobs) as ex:
            results = ex.map(scan_pages, [args.pdf] * len(chunks), chunks,
                             [args.dpi] * len(chunks), [min_px] * len(chunks))
            for ch, res in zip(chunks, results):
                boards += res
                done += len(ch)
                print(f"\rscanning pages: {done}/{len(pages)}  diagrams: {len(boards)}",
                      end="", file=sys.stderr)
    else:
        for ch in chunks:
            boards += scan_pages(args.pdf, ch, args.dpi, min_px)
            done += len(ch)
            print(f"\rscanning pages: {done}/{len(pages)}  diagrams: {len(boards)}",
                  end="", file=sys.stderr)
    print(file=sys.stderr)
    if not boards:
        print("No chess diagrams found.", file=sys.stderr)
        return 1

    if args.crops:
        os.makedirs(args.crops, exist_ok=True)
        for b in boards:
            cv2.imwrite(os.path.join(args.crops, f"p{b.page:04d}_{b.index}.png"), b.img)

    # ---- 2. recognise pieces ----------------------------------------------
    print("recognising pieces...", file=sys.stderr)
    recognise(boards)

    # ---- 3. output -----------------------------------------------------------
    rows = []
    for b in boards:
        fen = to_fen(b.labels, b.to_move or "w", args.flipped)
        st = fen_status(fen)
        if b.to_move is None and st == "illegal":
            # nothing on the page says whose move it is: take the side that is legal
            alt = to_fen(b.labels, "b", args.flipped)
            if fen_status(alt) not in ("illegal", "bad"):
                fen, st = alt, fen_status(alt)
        rows.append((b, fen, st))
        flag = "" if st in ("ok", "") else f"   [{st}]"
        print(f"page {b.page} #{b.index}: {fen}{flag}")

    if args.out and args.out.lower().endswith(".epd"):
        # Woodpecker Trainer format: FEN + id label; unreadable diagrams commented out
        book = os.path.splitext(os.path.basename(args.pdf))[0].replace('"', "'")
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.write(f"# {book}: {len(rows)} diagrams converted by pdf2fen\n")
            for b, fen, st in rows:
                line = f'{fen} id "{book} p.{b.page} #{b.index}";'
                fh.write(line + "\n" if st in ("ok", "") else f"# [{st}] {line}\n")
        print(f"Wrote {len(rows)} positions to {args.out} (Woodpecker format)", file=sys.stderr)
    elif args.out and args.out.lower().endswith(".txt"):
        with open(args.out, "w", encoding="utf-8") as fh:
            fh.writelines(fen + "\n" for _, fen, _ in rows)
        print(f"Wrote {len(rows)} FENs to {args.out}", file=sys.stderr)
    elif args.out:
        with open(args.out, "w", newline="", encoding="utf-8") as fh:
            w = csv.writer(fh)
            w.writerow(["page", "diagram", "x0", "y0", "x1", "y1", "fen", "status"])
            for b, fen, st in rows:
                w.writerow([b.page, b.index, *[f"{v:.1f}" for v in b.pdf_rect], fen, st])
        print(f"Wrote {len(rows)} rows to {args.out}", file=sys.stderr)

    bad = sum(st not in ("ok", "") for _, _, st in rows)
    print(f"{len(rows)} diagrams, {bad} flagged (illegal, or already checkmate/stalemate).", file=sys.stderr)
    return 0


if __name__ == "__main__":
    sys.exit(main())
