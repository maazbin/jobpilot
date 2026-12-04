// scripts/linkedin-pk-apply.mjs — find LinkedIn Easy Apply jobs across Islamabad / Lahore / Karachi
// and submit them through the logged-in debug Chrome. LinkedIn is the fast, reliable channel while
// Indeed keeps its Apply button suppressed for this profile.
//
// Usage: node scripts/linkedin-pk-apply.mjs [--max=50] [--dry] [--pages=2]
import { getContext } from '../src/agent/browser.js';
import { easyApply } from '../src/mcp/easyapply.js';
import { upsertJobs, rows, initDB, setStatus, setFields, save } from '../src/tracker.js';

const SLEEP = ms => new Promise(r => setTimeout(r, ms));
const MAX = Number((process.argv.find(a => a.startsWith('--max=')) || '--max=50').split('=')[1]) || 50;
const PAGES = Number((process.argv.find(a => a.startsWith('--pages=')) || '--pages=2').split('=')[1]) || 2;
const DRY = process.argv.includes('--dry');
const COLLECT_ONLY = process.argv.includes('--collect-only');
const EXTRA = process.argv.includes('--extra');

const CITIES = ['Islamabad, Pakistan', 'Lahore, Pakistan', 'Karachi, Pakistan'];
const ROLES = ['Full Stack Developer', 'Frontend Developer', 'Backend Developer', 'Software Engineer',
  'React Developer', 'Node.js Developer', 'MERN Stack Developer', 'Web Developer'];
const CITIES_EXTRA = ['Rawalpindi, Pakistan', 'Faisalabad, Pakistan', 'Peshawar, Pakistan', 'Pakistan'];
const ROLES_EXTRA = ['TypeScript Developer', 'JavaScript Developer', 'Python Developer', 'PHP Developer',
  'Laravel Developer', 'WordPress Developer', 'Senior Software Engineer', 'Junior Software Engineer',
  'Application Developer', 'DevOps Engineer', 'QA Engineer', 'React Native Developer',
  'Next.js Developer', 'Full Stack Engineer', 'Software Developer', '.NET Developer', 'Java Developer'];
const searchCities = EXTRA ? [...CITIES, ...CITIES_EXTRA] : CITIES;
const searchRoles = EXTRA ? [...ROLES, ...ROLES_EXTRA] : ROLES;
const fromage = EXTRA ? 'r2592000' : 'r604800';

await initDB();
const today = new Date().toISOString().slice(0, 10);
const appliedToday = () => rows(`SELECT COUNT(*) n FROM jobs WHERE status='applied' AND applied_at LIKE '${today}%'`)[0]?.n || 0;

const ctx = await getContext();
const page = await ctx.newPage();
page.setDefaultTimeout(30000);

// ── 1. Collect Easy Apply listings ────────────────────────────────────────────
let found = 0;
for (const role of searchRoles) {
  for (const city of searchCities) {
    for (let p = 0; p < PAGES; p++) {
      const url = `https://www.linkedin.com/jobs/search/?keywords=${encodeURIComponent(role)}&location=${encodeURIComponent(city)}&f_AL=true&f_TPR=${fromage}&sortBy=DD&start=${p * 25}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeout: 45000 }).catch(() => {});
      await SLEEP(3500);
      await page.evaluate(() => window.scrollBy(0, 1200)).catch(() => {});
      await SLEEP(1200);
      const cards = await page.evaluate(() => {
        const out = [];
        const anchors = [...document.querySelectorAll('a.job-card-container__link, a[href*="/jobs/view/"]')];
        for (const a of anchors) {
          const href = a.getAttribute('href') || '';
          const id = (href.match(/\/jobs\/view\/(\d+)/) || [])[1] || a.closest('[data-occludable-job-id]')?.getAttribute('data-occludable-job-id') || '';
          if (!id) continue;
          const card = a.closest('li') || a.closest('[data-occludable-job-id]') || a.parentElement;
          const text = (card?.innerText || '').replace(/\s+/g, ' ').trim();
          const title = (a.innerText || '').replace(/\s+/g, ' ').trim() || text.split(' ').slice(0, 8).join(' ');
          const company = (card?.querySelector('.artdeco-entity-lockup__subtitle, .job-card-container__company-name, .artdeco-entity-lockup__caption')?.innerText || '').trim();
          const location = (card?.querySelector('.job-card-container__metadata-item, .artdeco-entity-lockup__metadata li, .job-card-container__metadata-wrapper')?.innerText || '').trim();
          out.push({ id, title, company, location, text: text.slice(0, 400) });
        }
        return out;
      }).catch(() => []);
      if (!cards.length) continue;
      const jobs = cards.map(c => ({
        source: 'linkedin',
        company: c.company || '',
        role: c.title || '',
        location: c.location || city,
        url: `https://www.linkedin.com/jobs/view/${c.id}/`,
        applyUrl: `https://www.linkedin.com/jobs/view/${c.id}/`,
        portal: 'linkedin',
        channel: 'easy_apply',
        status: 'new',
        remote: /remote/i.test(c.location + ' ' + c.text),
        description: c.text,
      })).filter(j => j.role);
      const n = upsertJobs(jobs);
      found += n;
      console.log(`[find] ${role} / ${city} p${p + 1}: ${cards.length} cards, ${n} new`);
      await SLEEP(1500);
    }
  }
}

if (COLLECT_ONLY) {
  await page.close().catch(() => {});
  console.log(JSON.stringify({ ok: true, found, collectOnly: true }));
  process.exit(0);
}

// ── 2. Apply ─────────────────────────────────────────────────────────────────
const queue = rows(
  `SELECT url, company, role, location, status FROM jobs
   WHERE source='linkedin' AND channel='easy_apply'
     AND (status='new' OR notes LIKE 'no_easy_apply%' OR notes LIKE 'stuck%' OR notes LIKE 'throttled%')
   ORDER BY CASE WHEN location LIKE 'Islamabad%' THEN 0 WHEN location LIKE 'Lahore%' THEN 1
                 WHEN location LIKE 'Karachi%' THEN 2 ELSE 3 END, added_at DESC
   LIMIT 120`
);
let applied = 0, tried = 0, throttled = 0;
const results = [];
for (const job of queue) {
  if (appliedToday() >= MAX) { console.log('[stop] daily target reached'); break; }
  if (throttled >= 2) { console.log('[stop] LinkedIn throttled twice'); break; }
  tried++;
  let r = null;
  try {
    r = await easyApply({ url: job.url, job: { company: job.company, role: job.role, location: job.location } });
  } catch (e) { r = { ok: false, result: 'error', detail: String(e.message || e).slice(0, 160) }; }
  const result = r?.result || 'error';
  results.push({ company: job.company, role: job.role, result });
  if (result === 'applied') {
    applied++;
    setStatus(job.url, 'applied', 'LinkedIn Easy Apply (verified)');
    console.log(`[applied ${applied}/${MAX}] ${job.company} — ${job.role}`);
  } else if (result === 'daily_limit' || result === 'throttled') {
    throttled++;
    setFields(job.url, { notes: `throttled — ${String(r.detail || '').slice(0, 120)}` });
    console.log(`[${result}] ${job.company} — ${job.role}`);
  } else if (result === 'no_easy_apply') {
    setFields(job.url, { notes: 'no_easy_apply — external apply, skip' });
    console.log(`[no-external] ${job.company} — ${job.role}`);
  } else {
    setFields(job.url, { notes: `${result} — ${String(r?.detail || '').slice(0, 140)}` });
    console.log(`[${result}] ${job.company} — ${job.role} :: ${String(r?.detail || '').slice(0, 100)}`);
  }
  save();
  await SLEEP(20000 + Math.floor(Math.random() * 25000));
}

await page.close().catch(() => {});
console.log(JSON.stringify({ ok: true, found, tried, applied, appliedToday: appliedToday(), results }, null, 1).slice(0, 5000));
