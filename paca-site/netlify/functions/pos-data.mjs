import { getStore } from "@netlify/blobs";

/* Shared store for the concessions register at /pos/.
 *
 * Set POS_PASSPHRASE in Netlify's environment variables to lock it down.
 * Leave it unset and anyone who finds the page can read and write.
 *
 * Each register keeps its own copy on the device and sends only what
 * changed. Records merge one at a time (the newest edit of a record wins),
 * so two registers can sell at once without erasing each other's sales.
 * Every save gets a sequence number; a register asks for everything newer
 * than the last number it saw. */

const STORE = "paca-pos";
const KEY = "state";
const PASS = process.env.POS_PASSPHRASE || "";
const KINDS = ["items", "sales", "moves", "shifts", "pics"];
const LOG_MAX = 500;          // recent saves remembered, to spot one that got overwritten
const MAX_BODY = 4_000_000;   // bytes per request
const MAX_REC = 16_000;       // bytes per record
const MAX_PIC = 200_000;      // bytes per item picture (the register shrinks photos to well under this)
const PIC_DATA = /^data:image\/(jpeg|png|webp);base64,[A-Za-z0-9+/]+=*$/;
const PAGE = Number(process.env.POS_PAGE) || 6000;   // records per reply; a new register pages through the rest
const PAGE_BYTES = Number(process.env.POS_PAGE_BYTES) || 2_500_000;   // and bytes per reply, well under Netlify's 6 MB

const blank = () => ({ v: 1, seq: 0, head: "", log: [], items: {}, sales: {}, moves: {}, shifts: {}, pics: {}, config: null });

const json = (body, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", "cache-control": "no-store" }
  });

// Staging copies (branch deploys and deploy previews have "--" in their
// address) use their own data so tests never touch the real sales.
function isStaging(req, context) {
  const c = context && context.deploy && context.deploy.context;
  if (c === "branch-deploy" || c === "deploy-preview") return true;
  try { return new URL(req.url).hostname.includes("--"); } catch (e) { return false; }
}

const saveId = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);

function okRecord(r, kind) {
  if (!r || typeof r !== "object" || typeof r.id !== "string" || !r.id || r.id.length > 64 || !/^[\w.:-]+$/.test(r.id) || !Number.isFinite(r.u)) return false;
  const size = JSON.stringify(r).length;
  if (kind === "pics") return size <= MAX_PIC && (r.del ? true : typeof r.data === "string" && PIC_DATA.test(r.data));
  return size <= MAX_REC;
}

export default async (req, context) => {
  const store = getStore({ name: isStaging(req, context) ? STORE + "-staging" : STORE, consistency: "strong" });

  if (PASS) {
    const given = req.headers.get("x-pos-key") || "";
    if (given !== PASS) return json({ error: "locked" }, 401);
  }

  if (req.method === "GET") {
    const cur = (await store.get(KEY, { type: "json" })) || blank();
    const counts = {};
    for (const k of KINDS) counts[k] = Object.keys(cur[k] || {}).length;
    return json({ ok: true, seq: cur.seq || 0, counts, updatedAt: cur.updatedAt || null });
  }
  if (req.method !== "POST") return json({ error: "method" }, 405);

  const text = await req.text();
  if (text.length > MAX_BODY) return json({ error: "too big" }, 413);
  let body;
  try { body = JSON.parse(text); }
  catch { return json({ error: "bad body" }, 400); }
  if (!body || typeof body !== "object") return json({ error: "bad body" }, 400);

  const cur = (await store.get(KEY, { type: "json" })) || blank();
  for (const k of KINDS) cur[k] = cur[k] || {};
  cur.log = Array.isArray(cur.log) ? cur.log : [];
  cur.seq = Number(cur.seq) || 0;

  const since = Number(body.since) || 0;
  const head = typeof body.head === "string" ? body.head : "";
  /* Send everything back when the register is new, or when the last save it
   * saw is missing from the log (another save landed on top of it). The
   * register then resends its recent work, so nothing stays lost. */
  const known = head === (cur.head || "") || cur.log.some((e) => e.w === head);
  const paging = body.page === true;   // the register is partway through a multi-page pull
  const full = since <= 0 || since > cur.seq || (!paging && !known);

  const next = cur.seq + 1;
  let changed = false;
  const push = body.push && typeof body.push === "object" ? body.push : {};
  for (const k of KINDS) {
    const list = Array.isArray(push[k]) ? push[k] : [];
    for (const r of list) {
      if (!okRecord(r, k)) continue;
      const ex = cur[k][r.id];
      if (ex && !(r.u > (ex.u || 0))) continue;
      cur[k][r.id] = { ...r, s: next };
      changed = true;
    }
  }
  const cfg = body.config;
  if (cfg && typeof cfg === "object" && Number.isFinite(cfg.u) && JSON.stringify(cfg).length <= MAX_REC) {
    if (!cur.config || cfg.u > (cur.config.u || 0)) { cur.config = { ...cfg, s: next }; changed = true; }
  }

  if (changed) {
    cur.seq = next;
    cur.head = saveId();
    cur.log.push({ w: cur.head, s: cur.seq });
    if (cur.log.length > LOG_MAX) cur.log = cur.log.slice(-LOG_MAX);
    cur.updatedAt = Date.now();
    await store.setJSON(KEY, cur);
  }

  /* Send what the register doesn't have yet, oldest saves first, a page at a
   * time so a years-deep pull never runs past Netlify's reply size limit. */
  const from = full ? 0 : since;
  const rows = [];
  for (const k of KINDS) for (const r of Object.values(cur[k])) if ((r.s || 0) > from) rows.push([k, r]);
  rows.sort((a, b) => (a[1].s || 0) - (b[1].s || 0));
  let cut = 0, bytes = 0, upto = cur.seq, more = false;
  for (; cut < rows.length; cut++) {
    const s = rows[cut][1].s || 0, prev = cut ? rows[cut - 1][1].s || 0 : s;
    if (cut && (cut >= PAGE || bytes >= PAGE_BYTES) && s !== prev) { more = true; upto = prev; break; }   // never split one save
    bytes += JSON.stringify(rows[cut][1]).length;
  }
  const pull = {};
  for (const k of KINDS) pull[k] = [];
  for (let i = 0; i < cut; i++) pull[rows[i][0]].push(rows[i][1]);
  const config = cur.config && (cur.config.s || 0) > from ? cur.config : null;
  return json({ seq: upto, head: more ? "" : cur.head || "", full, more, pull, config });
};
