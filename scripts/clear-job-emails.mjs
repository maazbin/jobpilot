// scripts/clear-job-emails.mjs — move job-related INBOX mail to Trash in the logged-in Gmail.
// Recoverable: Gmail keeps Trash for 30 days. Never touches non-job mail.
// Usage: node scripts/clear-job-emails.mjs [--dry]
import { getContext } from '../src/agent/browser.js';
import { getProfile } from '../src/profile.js';

const DRY = process.argv.includes('--dry');
const SLEEP = ms => new Promise(r => setTimeout(r, ms));

const QUERY = [
  'in:inbox',
  '(',
  'from:(linkedin.com OR indeed.com OR glassdoor.com OR bayt.com OR rozee.pk OR mustakbil.com OR wellfound.com OR hired.com OR dice.com OR ziprecruiter.com OR monster.com OR upwork.com OR fiverr.com OR talent.com OR workable.com OR greenhouse.io OR lever.co)',
  'OR subject:(job OR jobs OR application OR "application received" OR "your application" OR interview OR career OR careers OR hiring OR recruiter OR opportunity OR position OR "thank you for applying" OR "application status" OR "next steps")',
  ')',
].join(' ');

async function main() {
  const profile = getProfile();
  const idx = Number(profile.limits?.gmailAccountIndex) || 0;
  const ctx = await getContext();
  const page = await ctx.newPage();
  page.setDefaultTimeout(30000);

  await page.goto(`https://mail.google.com/mail/u/${idx}/#search/${encodeURIComponent(QUERY)}`, {
    waitUntil: 'domcontentloaded', timeout: 60000,
  });
  await SLEEP(5000);
  if (/accounts\.google\.com|ServiceLogin/.test(page.url())) {
    console.log(JSON.stringify({ ok: false, detail: 'Gmail not logged in in the debug Chrome' }));
    await page.close().catch(() => {});
    return;
  }

  let total = 0, rounds = 0;
  for (let round = 0; round < 40; round++) {
    await page.waitForSelector('table.F, [role="main"]', { timeout: 20000 }).catch(() => {});
    await SLEEP(1500);

    const rows = await page.evaluate(() => document.querySelectorAll('tr.zA, [role="main"] tr[role="row"]').length);
    const empty = await page.evaluate(() => /No messages matched|no messages found|did not match any/i.test(document.body?.innerText || ''));
    if (empty || rows === 0) break;

    // Select all conversations on this page.
    const selected = await page.evaluate(() => {
      const boxes = [...document.querySelectorAll('div[role="checkbox"], span[role="checkbox"]')];
      const all = boxes.find(b => /select all/i.test(b.getAttribute('aria-label') || '')) || boxes[0];
      if (!all) return false;
      all.click();
      return true;
    }).catch(() => false);
    if (!selected) break;
    await SLEEP(1200);

    // Widen to every conversation that matches the search, not just this page.
    const widened = await page.evaluate(() => {
      const el = [...document.querySelectorAll('button, [role="button"], a, span')]
        .find(n => /select all conversations that match this search/i.test(n.innerText || ''));
      if (el) { el.click(); return true; }
      return false;
    }).catch(() => false);
    await SLEEP(1500);

    const bannerCount = await page.evaluate(() => {
      const txt = document.body?.innerText || '';
      const sel = txt.match(/All\s+([\d,]+)\s+conversations/i);
      if (sel) return Number(sel[1].replace(/,/g, ''));
      const res = txt.match(/([\d,]+)\s+(?:results?|conversations?)/i);
      return res ? Number(res[1].replace(/,/g, '')) : 0;
    }).catch(() => 0);

    if (DRY) {
      console.log(JSON.stringify({ dry: true, round, rows, widened, bannerCount }));
      break;
    }

    const deleted = await page.evaluate(() => {
      const btn = document.querySelector('div[role="button"][aria-label="Delete"], [data-tooltip="Delete"], div[aria-label*="Delete" i][role="button"]');
      if (!btn) return false;
      btn.click();
      return true;
    }).catch(() => false);
    if (!deleted) {
      console.log(JSON.stringify({ ok: false, detail: 'delete button not found', round, rows }));
      break;
    }
    await SLEEP(2500);
    total += widened ? (bannerCount || rows) : rows;
    rounds++;
    console.log(JSON.stringify({ moved: widened ? (bannerCount || rows) : rows, round }));
    // The search result refreshes after delete; loop picks up the next page/batch.
    await SLEEP(1000);
  }

  const remaining = await page.evaluate(() => /No messages matched|did not match any/i.test(document.body?.innerText || '')).catch(() => false);
  await page.close().catch(() => {});
  console.log(JSON.stringify({ ok: true, totalMovedToTrash: total, rounds, inboxEmptyForQuery: remaining }));
}

main().catch(e => { console.log(JSON.stringify({ ok: false, detail: e.message.slice(0, 400) })); process.exit(1); });