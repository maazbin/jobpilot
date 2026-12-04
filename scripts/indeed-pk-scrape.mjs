// scripts/indeed-pk-scrape.mjs — collect fresh Indeed Pakistan jobs (Islamabad/Lahore/Karachi).
// Drives the logged-in debug Chrome, saves leads to data/jobs.db (source: indeed_pk).
// Usage: node scripts/indeed-pk-scrape.mjs [--dump] [--max=25]
import { getContext } from '../src/agent/browser.js';
import { getProfile } from '../src/profile.js';
import { upsertJobs, rows, initDB, save, setFields } from '../src/tracker.js';
import { relToIso } from '../src/mcp/sources.js';

const SLEEP = ms => new Promise(r => setTimeout(r, ms));
const DUMP = process.argv.includes('--dump');
const MAX = Number((process.argv.find(a => a.startsWith('--max=')) || '--max=25').split('=')[1]) || 25;
const CITIES = ['Islamabad', 'Lahore', 'Karachi'];
const EXTRA_CITIES = ['Rawalpindi', 'Faisalabad', 'Peshawar'];
const FROMAGE = 7; // posted in the last 7 days

await initDB();
const profile = getProfile();
const baseRoles = (profile.preferences?.roles || []).length
  ? profile.preferences.roles
  : ['Full Stack Developer', 'Frontend Developer', 'Backend Developer', 'Software Engineer'];
const roles = [...new Set([
  ...baseRoles,
  'React Developer', 'Node.js Developer', 'MERN Stack Developer',
  'Web Developer', 'Software Developer', 'JavaScript Developer',
  'TypeScript Developer', 'Full Stack Engineer', 'Frontend Engineer',
  'Backend Engineer', 'Python Developer', 'PHP Developer', 'Laravel Developer',
  'WordPress Developer', 'Application Developer', 'React Native Developer',
  'DevOps Engineer', 'QA Engineer', 'Junior Software Engineer', 'Trainee Developer',
])];

// Keep only roles actually located in Pakistan (or remote-PK). Drop foreign results.
const FOREIGN = /\b(?:united states|usa|u\.s\.|india|bangalore|bengaluru|hyderabad,? (?:india|telangana)|uk|united kingdom|london|canada|toronto|australia|sydney|dubai|uae|saudi|qatar|singapore|germany|berlin|netherlands|poland|philippines|egypt|nigeria|kenya|south africa|brazil|mexico)\b/i;
const PK_PLACE = /islamabad|lahore|karachi|rawalpindi|faisalabad|peshawar|multan|gujranwala|sialkot|hyderabad|quetta|pakistan/i;
function inPakistan(job) {
  const loc = `${job.location || ''} ${job.description || ''}`;
  if (FOREIGN.test(loc) && !PK_PLACE.test(loc)) return false;
  return PK_PLACE.test(loc) || /remote/i.test(loc);
}

function canonical(href) {
  try {
    const u = new URL(href, 'https://pk.indeed.com');
    const jk = u.searchParams.get('jk');
    return jk ? `https://pk.indeed.com/viewjob?jk=${jk}` : '';
  } catch { return ''; }
}

async function scrapeOne(page, role, city, start = 0) {
  const loc = city ? `&l=${encodeURIComponent(city)}` : '';
  const url = `https://pk.indeed.com/jobs?q=${encodeURIComponent(role)}${loc}&fromage=${FROMAGE}&sort=date${start ? `&start=${start}` : ''}`;
  await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
  await SLEEP(3500);
  for (let i = 0; i < 6; i++) { await page.evaluate(() => window.scrollBy(0, 900)).catch(() => {}); await SLEEP(500); }

  const bodyText = await page.evaluate(() => document.body?.innerText?.slice(0, 300) || '').catch(() => '');
  if (/verify you are human|are you a robot|checking your browser|captcha/i.test(bodyText)) {
    return { ok: false, detail: 'human check on search page', jobs: [] };
  }

  const found = await page.evaluate(() => {
    // 2026 Indeed markup: the title anchor itself carries data-jk and .jcs-JobTitle;
    // the card is an ancestor (li / div.cardOutline). Walk up to the card, then read it.
    const anchors = [...document.querySelectorAll('a[data-jk], a.jcs-JobTitle')];
    const seen = new Set();
    const out = [];
    const pickText = (root, sels) => {
      for (const s of sels) { const el = root.querySelector(s); const t = (el?.innerText || '').trim(); if (t) return t; }
      return '';
    };
    for (const a of anchors) {
      const jk = a.getAttribute('data-jk') || (a.href.match(/[?&]jk=([a-f0-9]+)/i) || [])[1] || '';
      if (!jk || seen.has(jk)) continue;
      seen.add(jk);
      let card = a.closest('li');
      if (!card) {
        let node = a;
        for (let i = 0; i < 5 && node.parentElement; i++) {
          node = node.parentElement;
          if (node.querySelector('[data-testid="company-name"], [class*="companyName"], [class*="salary-snippet"], [data-testid="text-location"]')) { card = node; break; }
        }
      }
      if (!card) card = a.parentElement?.parentElement || a;
      const title = (a.innerText || '').trim() || pickText(card, ['h2 span', 'h2', '[class*="jobTitle"] span']);
      const company = pickText(card, ['[data-testid="company-name"]', '[class*="companyName"]', '.companyName', '.company']);
      const location = pickText(card, ['[data-testid="text-location"]', '[class*="companyLocation"]', '.companyLocation']);
      const salary = pickText(card, ['[class*="salary-snippet"]', '[class*="metadata salary"]', '.salary-snippet', '[data-testid="attribute_snippet_testid"]']);
      const date = pickText(card, ['[data-testid="myJobsStateDate"]', '.date', 'span[class*="date"]', '[class*="date"]']);
      const text = (card.innerText || '').replace(/\s+/g, ' ').trim();
      out.push({
        jk, title, company, location, salary, date,
        easily: /easily apply/i.test(text),
        href: a.getAttribute('href') || `/viewjob?jk=${jk}`,
        text: text.slice(0, 600),
      });
    }
    return out;
  }).catch(() => []);

  if (DUMP) {
    console.log(JSON.stringify({ role, city, url, count: found.length, sample: found.slice(0, 3) }, null, 2));
  }

  const jobs = found.slice(0, MAX).map(x => ({
    source: 'indeed_pk',
    company: x.company || '',
    role: x.title || '',
    location: x.location || city,
    salary: x.salary || '',
    url: canonical(x.href) || `https://pk.indeed.com/viewjob?jk=${x.jk}`,
    applyUrl: canonical(x.href) || `https://pk.indeed.com/viewjob?jk=${x.jk}`,
    portal: 'indeed',
    channel: 'form',
    status: 'new',
    remote: /remote|work from home/i.test(`${x.location} ${x.text}`),
    postedAt: relToIso(x.date) || '',
    description: x.text,
    note: x.easily ? 'easily_apply' : '',
  })).filter(j => j.url && j.role);

  return { ok: true, detail: `${jobs.length} cards`, jobs };
}

const ctx = await getContext();
const page = await ctx.newPage();
page.setDefaultTimeout(40000);
const all = [];
const seenJk = new Set();
const PLACEHOLDER_JK = new Set(['890abcdef0123456', '0f1e2d3c4b5a6978', 'fedcba9876543210', 'abcdef0123456789', '123456789abcdef0', '789abcdef0123456', 'cdef0123456789ab']);
const add = (list) => {
  let n = 0;
  for (const j of list) {
    if (!inPakistan(j)) continue;
    const jk = (j.url.match(/jk=([a-f0-9]+)/i) || [])[1] || '';
    if (!jk || PLACEHOLDER_JK.has(jk)) continue;
    if (seenJk.has(jk)) continue;
    seenJk.add(jk);
    all.push(j);
    n++;
  }
  return n;
};
const hasEnough = () => all.length >= 150;

// Phase 1 — core roles × the three target cities, two pages each.
const coreRoles = roles.slice(0, 14);
const extraRoles = roles.slice(14);
for (const role of coreRoles) {
  for (const city of CITIES) {
    for (const start of [0, 10]) {
      if (hasEnough()) break;
      const r = await scrapeOne(page, role, city, start);
      const n = add(r.jobs);
      console.log(`[scrape] ${role} / ${city} p${start / 10 + 1}: ${r.detail} (+${n} pk, total ${all.length})`);
      await SLEEP(1800);
    }
  }
}
// Phase 2 — remaining keyword variants in the three cities (first page only).
for (const role of extraRoles) {
  if (hasEnough()) break;
  for (const city of CITIES) {
    if (hasEnough()) break;
    const r = await scrapeOne(page, role, city);
    const n = add(r.jobs);
    console.log(`[scrape] ${role} / ${city}: ${r.detail} (+${n} pk, total ${all.length})`);
    await SLEEP(1800);
  }
}
// Phase 3 — nearby tech hubs.
for (const city of EXTRA_CITIES) {
  for (const role of ['software engineer', 'full stack developer', 'web developer', 'React developer']) {
    if (hasEnough()) break;
    const r = await scrapeOne(page, role, city);
    const n = add(r.jobs);
    console.log(`[scrape] ${role} / ${city}: ${r.detail} (+${n} pk, total ${all.length})`);
    await SLEEP(1800);
  }
}
// Phase 4 — Pakistan-wide fallback (remote-PK and unlisted locations), filtered to PK.
if (all.length < 120) {
  for (const role of coreRoles) {
    if (all.length >= 120) break;
    for (const start of [0, 10]) {
      if (all.length >= 120) break;
      const r = await scrapeOne(page, role, '', start);
      const n = add(r.jobs);
      console.log(`[scrape] ${role} / PAKISTAN p${start / 10 + 1}: ${r.detail} (+${n} pk, total ${all.length})`);
      await SLEEP(1800);
    }
  }
}
await page.close().catch(() => {});

if (!DUMP) {
  const newCount = upsertJobs(all);
  // Keep the newest posted_at per URL from this run for the apply queue ordering.
  for (const j of all) if (j.postedAt) setFields(j.url, { posted_at: j.postedAt });
  save();
  const inbox = rows(`SELECT COUNT(*) n FROM jobs WHERE source='indeed_pk' AND status='new'`)[0]?.n || 0;
  console.log(JSON.stringify({ ok: true, scraped: all.length, newSaved: newCount, queueNew: inbox }));
} else {
  console.log(JSON.stringify({ ok: true, scraped: all.length }));
}