// scripts/indeed-pk-classify.mjs — classify queued Indeed PK leads by how they can be applied to.
// Reads viewjob pages in the logged-in debug Chrome and records, per job:
//   ia      → Indeed Apply button rendered (SmartApply possible)
//   offsite → "Apply on company site" (drive via applyForm/resolveIndeed)
//   none    → no apply UI at all (Indeed suppressed it; skip or email)
//   expired → posting no longer accepts applications
// Usage: node scripts/indeed-pk-classify.mjs [--limit=60] [--all]
import { getContext } from '../src/agent/browser.js';
import { rows, initDB, setFields, save } from '../src/tracker.js';

const SLEEP = ms => new Promise(r => setTimeout(r, ms));
const LIMIT = Number((process.argv.find(a => a.startsWith('--limit=')) || '--limit=60').split('=')[1]) || 60;
const ALL = process.argv.includes('--all');

await initDB();
const jobs = rows(
  `SELECT url, company, role, location, status FROM jobs
   WHERE source='indeed_pk' AND ${ALL ? "status IN ('new','needs_manual')" : "status='new'"}
   ORDER BY added_at DESC LIMIT ${LIMIT}`
);

const ctx = await getContext();
const page = await ctx.newPage();
page.setDefaultTimeout(40000);

const results = [];
for (const j of jobs) {
  let kind = 'error', detail = '';
  try {
    await page.goto(j.url, { waitUntil: 'domcontentloaded', timeout: 40000 }).catch(() => {});
    await SLEEP(4500);
    const o = await page.evaluate(() => {
      const body = document.body?.innerText || '';
      const raw = window._initialData?.viewJobClientSideModel?.indeedApplyButtonContainer || {};
      const attrs = String(raw.indeedApplyAttributes || '');
      const noButtonUI = (attrs.match(/noButtonUI='([^']+)'/) || [])[1] || '';
      const pingback = (attrs.match(/pingbackUrl='([^']+)'/) || [])[1] || '';
      const asub = (pingback.match(/asub=([^&']+)/) || [])[1] || '';
      const applyLinks = [...document.querySelectorAll('a[href],button')]
        .map(e => ({
          t: (e.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 60),
          h: e.getAttribute('href') || '',
          tid: e.getAttribute('data-testid') || '',
        }))
        .filter(x => /apply/i.test(x.t) || /apply/i.test(x.h) || /apply/i.test(x.tid));
      const external = applyLinks.find(x => x.h && !/indeed\.com/.test(x.h) && /apply/i.test(x.t));
      const applystart = applyLinks.find(x => /applystart|\/rc\/clk/.test(x.h));
      return {
        noButtonUI,
        asub,
        ia: document.querySelectorAll('#indeedApplyButton').length > 0,
        expired: /no longer accepting applications|this job has expired|job you are looking for/i.test(body.slice(0, 1500)),
        external: external ? external.h : '',
        externalText: external ? external.t : '',
        applystart: applystart ? applystart.h : '',
        applyTexts: applyLinks.map(x => x.t).filter(Boolean).slice(0, 4),
      };
    }).catch(() => null);
    if (!o) { kind = 'error'; detail = 'evaluate failed'; }
    else if (o.expired) { kind = 'expired'; }
    else if (o.ia) { kind = 'ia'; }
    else if (o.external || o.applystart) { kind = 'offsite'; detail = o.external || o.applystart; }
    else if (/company site|company website/i.test(o.applyTexts.join(' '))) { kind = 'offsite'; }
    else { kind = 'none'; detail = 'asub=' + (o.asub || o.noButtonUI || '?'); }
  } catch (e) { kind = 'error'; detail = String(e.message || e).slice(0, 120); }
  results.push({ ...j, kind, detail });
  console.log(`[${kind}] ${j.company} — ${j.role} ${detail ? '(' + detail.slice(0, 70) + ')' : ''}`);
  if (kind === 'offsite') setFields(j.url, { notes: 'offsite' + (detail ? ' ' + detail.slice(0, 200) : '') });
  if (kind === 'expired') setFields(j.url, { notes: 'expired' });
  await SLEEP(2500);
}
save();
await page.close().catch(() => {});
const tally = results.reduce((a, r) => (a[r.kind] = (a[r.kind] || 0) + 1, a), {});
console.log(JSON.stringify({ ok: true, tally, offsite: results.filter(r => r.kind === 'offsite').map(r => ({ company: r.company, role: r.role, url: r.url, detail: r.detail })) }, null, 1));
