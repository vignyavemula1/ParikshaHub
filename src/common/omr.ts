import { PNG } from 'pngjs';
import { rng, EXAM } from './domain.ts';

// A real (small) OMR format. Each answer sheet is a grayscale PNG with:
//   - two black fiducial squares (top-left, top-right) used to validate the scan
//   - a roll-number grid: 8 digit columns x 10 rows (0-9)
//   - a shift grid: 3 bubbles
//   - 150 questions x 4 options (A-D), laid out in 3 columns of 50
// The reader measures mean darkness inside every bubble:
//   < 100 filled, > 170 empty, anything between is "ambiguous" -> human review.
// The hub simulator draws sheets; the ingest worker reads them back.

const BUBBLE = 6, PITCH = 9, MARGIN = 12;
const ROLL_DIGITS = 8;
const COLS = 3, PER_COL = 50;
const COL_W = 4 * PITCH + 14;
export const SHEET_W = MARGIN * 2 + COLS * COL_W;
const ROLL_Y = MARGIN + 16;
const SHIFT_Y = ROLL_Y + 10 * PITCH + 8;
const ANS_Y = SHIFT_Y + PITCH + 12;
export const SHEET_H = ANS_Y + PER_COL * PITCH + MARGIN;

type Pt = { x: number; y: number };
const rollBubble = (digitCol: number, value: number): Pt => ({ x: MARGIN + digitCol * PITCH, y: ROLL_Y + value * PITCH });
const shiftBubble = (shift: number): Pt => ({ x: MARGIN + (shift - 1) * PITCH, y: SHIFT_Y });
const answerBubble = (q: number, opt: number): Pt => {
  const col = Math.floor(q / PER_COL), row = q % PER_COL;
  return { x: MARGIN + col * COL_W + opt * PITCH, y: ANS_Y + row * PITCH };
};

export interface SheetSpec {
  rollNumber: string;          // 8 digits
  shift: number;               // 1..3
  responses: string[];         // 150 entries: 'A'..'D', '' (blank) or 'AC' (multiple marks)
  ambiguous?: number[];        // question indexes drawn with faint marks (needs human review)
  noiseSeed?: number;
}

export function drawSheet(spec: SheetSpec): Buffer {
  const png = new PNG({ width: SHEET_W, height: SHEET_H, colorType: 0, inputColorType: 0, bitDepth: 8 } as any);
  const r = rng(spec.noiseSeed ?? 1);
  const gray = Buffer.alloc(SHEET_W * SHEET_H, 0);
  for (let i = 0; i < gray.length; i++) gray[i] = 244 + Math.floor(r.next() * 4); // paper
  const fill = (x0: number, y0: number, w: number, h: number, level: number, jitter = 18) => {
    for (let y = y0; y < y0 + h; y++) for (let x = x0; x < x0 + w; x++) gray[y * SHEET_W + x] = Math.max(0, Math.min(255, level + Math.floor((r.next() - 0.5) * jitter)));
  };
  const ring = (p: Pt) => { // light printed bubble outline
    for (let x = p.x - 1; x <= p.x + BUBBLE; x++) { gray[(p.y - 1) * SHEET_W + x] = 200; gray[(p.y + BUBBLE) * SHEET_W + x] = 200; }
    for (let y = p.y - 1; y <= p.y + BUBBLE; y++) { gray[y * SHEET_W + p.x - 1] = 200; gray[y * SHEET_W + p.x + BUBBLE] = 200; }
  };
  fill(2, 2, 8, 8, 10, 4); fill(SHEET_W - 10, 2, 8, 8, 10, 4); // fiducials
  for (let d = 0; d < ROLL_DIGITS; d++) for (let v = 0; v < 10; v++) ring(rollBubble(d, v));
  for (let s = 1; s <= 3; s++) ring(shiftBubble(s));
  for (let q = 0; q < EXAM.questionsPerShift; q++) for (let o = 0; o < 4; o++) ring(answerBubble(q, o));
  spec.rollNumber.padStart(ROLL_DIGITS, '0').split('').forEach((ch, d) => { const p = rollBubble(d, Number(ch)); fill(p.x, p.y, BUBBLE, BUBBLE, 35); });
  { const p = shiftBubble(spec.shift); fill(p.x, p.y, BUBBLE, BUBBLE, 35); }
  const amb = new Set(spec.ambiguous ?? []);
  spec.responses.forEach((resp, q) => {
    for (const ch of resp) {
      const o = 'ABCD'.indexOf(ch); if (o < 0) continue;
      const p = answerBubble(q, o); fill(p.x, p.y, BUBBLE, BUBBLE, amb.has(q) ? 135 : 35);
    }
  });
  // pngjs wants RGBA input; expand gray to RGBA then encode as grayscale.
  for (let i = 0; i < gray.length; i++) { const j = i << 2; png.data[j] = png.data[j + 1] = png.data[j + 2] = gray[i]; png.data[j + 3] = 255; }
  return PNG.sync.write(png, { colorType: 0 });
}

export class CorruptSheetError extends Error { constructor(m: string) { super(m); this.name = 'CorruptSheetError'; } }

export interface ReadResult {
  rollNumber: string | null;
  shift: number | null;
  responses: string[];         // 'A'..'D', '' blank, or multi like 'AC'
  ambiguousQuestions: number[];
  issues: string[];            // anything that needs a human (ambiguous marks, unreadable roll/shift)
}

export function readSheet(buf: Buffer, opts: { ambiguousAsFilled?: boolean } = {}): ReadResult {
  let png: PNG;
  try { png = PNG.sync.read(buf); } catch (e: any) { throw new CorruptSheetError(`not a decodable PNG: ${e?.message}`); }
  if (png.width !== SHEET_W || png.height !== SHEET_H) throw new CorruptSheetError(`unexpected dimensions ${png.width}x${png.height}`);
  const at = (x: number, y: number) => png.data[(y * png.width + x) << 2];
  const mean = (p: Pt, size = BUBBLE) => { let s = 0; for (let y = p.y; y < p.y + size; y++) for (let x = p.x; x < p.x + size; x++) s += at(x, y); return s / (size * size); };
  if (mean({ x: 2, y: 2 }, 8) > 60 || mean({ x: SHEET_W - 10, y: 2 }, 8) > 60) throw new CorruptSheetError('fiducial marks missing (bad scan)');
  // ambiguousAsFilled models a human reviewer who looks at a faint mark and judges it intentional.
  const classify = (v: number) => (v < 100 ? 'filled' : v > 170 ? 'empty' : opts.ambiguousAsFilled ? 'filled' : 'ambiguous');
  const issues: string[] = [];
  let roll = '';
  for (let d = 0; d < ROLL_DIGITS; d++) {
    const marks = Array.from({ length: 10 }, (_, v) => classify(mean(rollBubble(d, v))));
    const filled = marks.flatMap((m, v) => (m === 'filled' ? [v] : []));
    if (filled.length !== 1 || marks.includes('ambiguous')) { issues.push(`roll digit ${d + 1} unreadable`); roll += '?'; } else roll += String(filled[0]);
  }
  const shiftMarks = [1, 2, 3].map((s) => classify(mean(shiftBubble(s))));
  const shiftFilled = shiftMarks.flatMap((m, i) => (m === 'filled' ? [i + 1] : []));
  if (shiftFilled.length !== 1 || shiftMarks.includes('ambiguous')) issues.push('shift unreadable');
  const responses: string[] = []; const ambiguousQuestions: number[] = [];
  for (let q = 0; q < EXAM.questionsPerShift; q++) {
    let resp = ''; let amb = false;
    for (let o = 0; o < 4; o++) { const c = classify(mean(answerBubble(q, o))); if (c === 'filled') resp += 'ABCD'[o]; else if (c === 'ambiguous') amb = true; }
    if (amb) ambiguousQuestions.push(q);
    responses.push(resp);
  }
  if (ambiguousQuestions.length) issues.push(`${ambiguousQuestions.length} ambiguous answer mark(s)`);
  return { rollNumber: roll.includes('?') ? null : roll, shift: shiftFilled.length === 1 ? shiftFilled[0] : null, responses, ambiguousQuestions, issues };
}

/** Deterministic simulated responses for a candidate: ability-based accuracy against the true key. */
export function simulateResponses(seed: number, rollNumber: string, key: string[]): string[] {
  const r = rng(seed ^ Number(rollNumber));
  const ability = 0.25 + r.next() * 0.65;
  const attemptRate = 0.6 + r.next() * 0.4;
  return key.map((k) => {
    if (!r.chance(attemptRate)) return '';
    if (r.chance(0.01)) return 'AB'; // occasional double mark
    if (r.chance(ability)) return k;
    return r.pick(['A', 'B', 'C', 'D'].filter((o) => o !== k));
  });
}
