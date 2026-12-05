import type express from 'express';
import { z } from 'zod';
import { ah, callJson } from '../common/http.ts';
import { config } from '../common/config.ts';
import { drawSheet, simulateResponses } from '../common/omr.ts';
import { generateKey, rng } from '../common/domain.ts';
import { sha256 } from '../common/png.ts';
import { log } from '../common/logger.ts';

// Scanning hub simulator: generates answer-sheet images for candidates who sat the
// exam in a district and uploads them to the platform's public scanning API, the
// way a real district hub would, over a "poor network".
// Faults (per run request):
//   breakAfter        stop uploading after this many sheets of a batch (connection lost)
//   duplicateBatch    upload a completed batch a second time (same batch ID)
//   corrupt           number of sheets whose image bytes are truncated (corrupt)
//   unreadable        number of sheets with faint/ambiguous marks (need a human)
//   batchSize         sheets per batch (default 200)
// The hub authenticates as the scanning agency, through the gateway, like a real client.

let tokenCache: { token: string; at: number } | undefined;
async function hubToken() {
  if (tokenCache && Date.now() - tokenCache.at < 30 * 60_000) return tokenCache.token;
  const r = await callJson(`${config.urls.gateway}/api/auth/login`, { body: { email: 'scanning@parikshahub.demo', password: process.env.SCANNING_PASSWORD ?? 'Scanning@123' } });
  if (r.status !== 200) throw new Error(`hub login failed: ${r.status}`);
  tokenCache = { token: r.body.token, at: Date.now() };
  return tokenCache.token;
}

async function api(method: string, path: string, body?: unknown) {
  return callJson(`${config.urls.gateway}/api/exam${path}`, { method, body, headers: { authorization: `Bearer ${await hubToken()}` }, timeoutMs: 30_000 });
}

async function putSheet(hubId: string, batchId: string, serial: string, png: Buffer) {
  const res = await fetch(`${config.urls.gateway}/api/exam/scan/batches/${hubId}/${batchId}/sheets/${serial}`, {
    method: 'PUT', body: new Uint8Array(png),
    headers: { 'content-type': 'image/png', 'x-sha256': sha256(png), authorization: `Bearer ${await hubToken()}` },
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok && res.status !== 409) throw new Error(`upload ${serial} failed: ${res.status} ${await res.text()}`);
  return res.status;
}

interface Planned { serial: string; png: Buffer }
const memory = new Map<string, Planned[]>(); // batches kept so an interrupted upload can resume with the same bytes

function planBatch(seed: number, sheets: { rollNumber: string; shift: number }[], corruptSerials: Set<string>, unreadableSerials: Set<string>): Planned[] {
  return sheets.map((s) => {
    const serial = `SH${s.rollNumber}`;
    const key = generateKey(seed, s.shift);
    const responses = simulateResponses(seed, s.rollNumber, key);
    let png = drawSheet({
      rollNumber: s.rollNumber, shift: s.shift, responses, noiseSeed: Number(s.rollNumber),
      ambiguous: unreadableSerials.has(serial) ? responses.flatMap((x, i) => (x ? [i] : [])).slice(0, 2) : undefined,
    });
    if (corruptSerials.has(serial)) png = png.subarray(0, Math.floor(png.length / 3)); // truncated file
    return { serial, png };
  });
}

async function uploadBatch(hubId: string, batchId: string, planned: Planned[], breakAfter?: number) {
  const manifest = planned.map((p) => ({ serial: p.serial, sha256: sha256(p.png) }));
  const created = await api('POST', '/scan/batches', { hubId, batchId, sheets: manifest });
  if (created.status >= 400) throw new Error(`create batch failed ${created.status} ${JSON.stringify(created.body)}`);
  const already = new Set<string>(created.body.received ?? []);
  const todo = planned.filter((p) => !already.has(p.serial));
  const limit = breakAfter === undefined ? todo.length : Math.min(breakAfter, todo.length);
  // Upload with a few parallel connections, like a real hub uploader.
  let next = 0; let sent = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (next < limit) { const p = todo[next++]; await putSheet(hubId, batchId, p.serial, p.png); sent++; }
  }));
  if (limit < todo.length) return { interrupted: true, sent };
  const done = await api('POST', `/scan/batches/${hubId}/${batchId}/complete`);
  return { interrupted: false, sent, complete: done.body };
}

export function mountHub(app: express.Express) {
  /** Generate and upload sheets for a district hub (or all hubs). */
  app.post('/hub/run', ah(async (req, res) => {
    const b = z.object({
      seed: z.number().int(), district: z.string().default('ALL'), batchSize: z.number().int().min(1).default(200),
      breakAfter: z.number().int().min(0).optional(), breakFraction: z.number().min(0).max(1).optional(), breakBatch: z.number().int().min(0).default(0),
      duplicateBatch: z.boolean().default(false), corrupt: z.number().int().min(0).default(0), unreadable: z.number().int().min(0).default(0),
      onlyRolls: z.array(z.string()).optional(),
    }).parse(req.body);
    const exp = await callJson(`${config.urls.exam}/internal/expected-sheets?district=${b.district}`);
    let sheets: { rollNumber: string; shift: number; district: string }[] = exp.body;
    if (b.onlyRolls) { const only = new Set(b.onlyRolls); sheets = sheets.filter((s) => only.has(s.rollNumber)); }
    const r = rng(b.seed ^ 0xc0ffee);
    const serials = sheets.map((s) => `SH${s.rollNumber}`);
    const shuffled = r.shuffle([...serials]);
    const corrupt = new Set(shuffled.slice(0, b.corrupt));
    const unreadable = new Set(shuffled.slice(b.corrupt, b.corrupt + b.unreadable));
    const byHub = new Map<string, typeof sheets>();
    for (const s of sheets) { const list = byHub.get(s.district) ?? []; list.push(s); byHub.set(s.district, list); }
    const report: any[] = [];
    let batchNo = 0;
    for (const [hubId, list] of byHub) {
      for (let i = 0; i < list.length; i += b.batchSize) {
        const batchId = `${hubId}-B${String(i / b.batchSize + 1).padStart(4, '0')}`;
        const planned = planBatch(b.seed, list.slice(i, i + b.batchSize), corrupt, unreadable);
        memory.set(`${hubId}/${batchId}`, planned);
        const breakHere = (b.breakAfter !== undefined || b.breakFraction !== undefined) && batchNo === b.breakBatch;
        const cut = b.breakFraction !== undefined ? Math.floor(planned.length * b.breakFraction) : b.breakAfter;
        const out = await uploadBatch(hubId, batchId, planned, breakHere ? cut : undefined);
        report.push({ hubId, batchId, sheets: planned.length, ...out });
        if (b.duplicateBatch && batchNo === 0 && !out.interrupted) {
          const again = await uploadBatch(hubId, batchId, planned); // the same batch, uploaded twice
          report.push({ hubId, batchId, duplicateUpload: true, ...again });
        }
        batchNo++;
      }
    }
    log.info('hub run finished', { batches: report.length });
    res.json({ batches: report, corruptSerials: [...corrupt], unreadableSerials: [...unreadable], totalSheets: sheets.length });
  }));

  /** Rescan: upload clean images for sheets whose earlier image was corrupt, in a new batch. */
  app.post('/hub/rescan', ah(async (req, res) => {
    const b = z.object({ seed: z.number().int(), serials: z.array(z.string()).min(1) }).parse(req.body);
    const exp = (await callJson(`${config.urls.exam}/internal/expected-sheets?district=ALL`)).body as { rollNumber: string; shift: number; district: string }[];
    const wanted = new Set(b.serials.map((s) => s.slice(2)));
    const sheets = exp.filter((e) => wanted.has(e.rollNumber));
    const planned = planBatch(b.seed, sheets, new Set(), new Set());
    const batchId = `RESCAN-${Date.now()}`;
    res.json(await uploadBatch(sheets[0]?.district ?? 'D01', batchId, planned));
  }));

  /** Resume an interrupted batch: ask the platform which sheets it has, send the rest. */
  app.post('/hub/resume', ah(async (req, res) => {
    const { hubId, batchId } = z.object({ hubId: z.string(), batchId: z.string() }).parse(req.body);
    const planned = memory.get(`${hubId}/${batchId}`);
    if (!planned) return res.status(404).json({ error: 'batch not in hub memory' });
    res.json(await uploadBatch(hubId, batchId, planned));
  }));
}
