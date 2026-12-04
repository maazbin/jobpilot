// scripts/indeed-pk-apply.mjs — apply to queued Indeed PK leads through their employer ATS.
//
// Indeed suppresses the in-page Apply button for most PK postings in this profile, but the
// posting's offsite apply route still resolves through /applystart to the real ATS
// (Greenhouse / Lever / Ashby / company form). This driver resolves that URL, then hands the
// real form to applyForm() for fill + submit, and records the true outcome in data/jobs.db.
//
// Usage: node scripts/indeed-pk-apply.mjs [--max=50] [--dry] [--limit=80]
import { getContext } from '../src/agent/browser.js';
import { applyForm } from '../src/mcp/forms.js';
import { rows, initDB, setStatus, setFields, save } from '../src/tracker.js';

const SLEEP = ms => new Promise(r => setTimeout(r, ms));
const MAX = Number((process.argv.find(a => a.startsWith('--max=')) || '--max=50').split('=')[1]) || 50;
const LIMIT = Number((process.argv.find(a => a.startsWith('--limit=')) || '--limit=80').split('=')[1]) || 80;
const DRY = process.argv.includes('--dry');
const CITY_ORDER = ['Islamabad', 'Lahore', 'Karachi'];

await initDB();
const today = new Date().toISOString().slice(0, 10);
const appliedToday = () => rows(`SELECT COUNT(*) n FROM jobs WHERE status='applied' AND applied_at LIKE '${today}%'`)[0]?.n || 0;

const pending = rows(
  `SELECT url, company, role, location, notes FROM jobs
   WHERE source='indeed_pk' AND status='new'
   ORDER BY CASE WHEN location LIKE 'Islamabad%' OR location LIKE 'Rawalpindi%' THEN 0
                 WHEN location LIKE 'Lahore%' THEN 1
                 WHEN location LIKE 'Karachi%' THEN 2 ELSE 3 END,
            added_at DESC
   LIMIT ${LIMIT}`
).filter(j => !String(j.notes || '').startsWith('expired') && !/[\u3000-\u9fff]/.test(j.role || '')
  && !/semiconductor|hardware engineer|sales|recruit|talent acquisition|internal\)/i.test(j.role || ''));

const ctx = await getContext();
const page = await ctx.newPage();
page.setDefaultTimeout(25000);

// Is this URL off Indeed (a real employer ATS) rather than Indeed's own page?
function isOffsite(href) {
  try { const h = new URL(href).hostname; return !!h && !/(^|\.)indeed\.com$/i.test(h); } catch { return false; }
}

function jkOf(url) { return (String(url).match(/[?&]jk=([a-f0-9]+)/i) || [])[1] || ''; }

// Resolve an Indeed posting to its offsite apply URL. Indeed hides its Apply button for most PK
// postings in this profile, but the posting still knows its "apply on company site" route. Open
// the viewjob page, harvest that route (it carries the tokens applystart needs), else try the bare
// applystart endpoint. Returns the employer URL or '' when the posting only applies inside Indeed.
async function resolveOffsite(job) {
  const note = String(job.notes || '');
  const marked = note.match(/offsite\s+(https?:\/\/\S+)/);
  const jk = jkOf(job.url);
  if (marked) {
    const m = marked[1];
    if (isOffsite(m)) return m;
    // Marked applystart URL: follow it (tokens make it redirect) and keep the landing host.
    await page.goto(m, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
    for (let i = 0; i < 8; i++) {
      await SLEEP(900);
      let href = ''; try { href = page.url(); } catch { break; }
      if (isOffsite(href)) return href;
    }
    return '';
  }
  if (!jk) return '';

  await page.goto(job.url, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
  await SLEEP(3500);
  const route = await page.evaluate(() => {
    const anchors = [...document.querySelectorAll('a[href]')];
    const site = anchors.find(a => /applystart|\/rc\/clk/.test(a.getAttribute('href') || '') && /apply|company/i.test((a.innerText || '') + ' ' + (a.getAttribute('aria-label') || '')));
    const ext = anchors.find(a => /apply/i.test(a.innerText || '') && a.href && !/indeed\.com/.test(a.href));
    const meta = document.querySelector('[data-indeed-apply-joburl]')?.getAttribute('data-indeed-apply-joburl') || '';
    return (site && site.getAttribute('href')) || (ext && ext.href) || meta || '';
  }).catch(() => '');
  if (route) {
    const abs = (() => { try { return new URL(route, 'https://pk.indeed.com').href; } catch { return route; } })();
    if (isOffsite(abs)) return abs;
    await page.goto(abs, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
    for (let i = 0; i < 8; i++) {
      await SLEEP(900);
      let href = ''; try { href = page.url(); } catch { break; }
      if (isOffsite(href)) return href;
    }
  }

  // No in-page route: the bare endpoint still resolves jobs that have an offsite application.
  await page.goto(`https://pk.indeed.com/applystart?jk=${jk}&from=vj`, { waitUntil: 'domcontentloaded', timeout: 35000 }).catch(() => {});
  let stable = '';
  for (let i = 0; i < 8; i++) {
    await SLEEP(1000);
    let href = ''; try { href = page.url(); } catch { break; }
    if (!isOffsite(href)) { stable = ''; if (/about:blank/.test(href)) break; continue; }
    if (href === stable) return href;
    stable = href;
  }
  return '';
}

let submitted = 0, tried = 0;
const outcomes = [];
for (const job of pending) {
  if (submitted >= MAX) break;
  if (appliedToday() >= MAX) { console.log('[stop] daily target reached'); break; }
  tried++;
  const label = `${job.company} — ${job.role}`;
  let outUrl = '', res = null;
  try {
    outUrl = await resolveOffsite(job);
    if (!outUrl) {
      setFields(job.url, { notes: 'noapply — Indeed hosts this application; no offsite route' });
      outcomes.push({ label, kind: 'noapply' });
      console.log(`[noapply] ${label}`);
      await SLEEP(2500 + Math.random() * 1500);
      continue;
    }
    if (DRY) { console.log(`[dry] ${label} → ${outUrl}`); outcomes.push({ label, kind: 'dry', outUrl }); continue; }
    console.log(`[apply] ${label} → ${outUrl.slice(0, 100)}`);
    const before = new Set(ctx.pages());
    const raced = await Promise.race([
      applyForm({ url: outUrl, submit: true, job: { company: job.company, role: job.role, url: job.url, location: job.location } }).then(r => ({ r })),
      new Promise(resolve => setTimeout(() => resolve({ timeout: true }), 180000)),
    ]);
    if (raced.timeout) {
      for (const p of ctx.pages()) if (!before.has(p)) await p.close().catch(() => {});
      res = { ok: false, result: 'timeout', detail: 'form not submitted within 3 minutes' };
    } else {
      res = raced.r;
    }
    if (res.ok && res.result === 'submitted') {
      submitted++;
      setStatus(job.url, 'applied', `ATS ${outUrl.slice(0, 180)} via applystart`);
      outcomes.push({ label, kind: 'submitted', outUrl });
      console.log(`[submitted ${submitted}/${MAX}] ${label} :: ${res.detail || ''}`);
    } else {
      const kind = res.result || 'failed';
      setFields(job.url, { notes: `${kind} — ${String(res.detail || '').slice(0, 180)}` });
      outcomes.push({ label, kind, detail: res.detail });
      console.log(`[${kind}] ${label} :: ${String(res.detail || '').slice(0, 140)}`);
    }
  } catch (e) {
    outcomes.push({ label, kind: 'error', detail: String(e.message || e).slice(0, 160) });
    console.log(`[error] ${label} :: ${String(e.message || e).slice(0, 140)}`);
  }
  save();
  // Pace submissions; never burst an ATS.
  const wait = 15000 + Math.floor(Math.random() * 20000);
  await SLEEP(wait);
}

await page.close().catch(() => {});
console.log(JSON.stringify({ ok: true, tried, submitted, appliedToday: appliedToday(), outcomes }, null, 1).slice(0, 6000));
