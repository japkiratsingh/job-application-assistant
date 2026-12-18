/**
 * Auto-Apply Runner — drives the existing console auto-apply scripts with Playwright,
 * so no more F12 + paste: it injects indeed-auto-apply.js / wellfound-auto-apply.js
 * into the page automatically on every load (that IS the "paste again" step).
 *
 * Usage:
 *   node auto-apply-runner.js indeed login      one-time: visible Chrome opens — log in manually, then close the window
 *   node auto-apply-runner.js indeed            dry run: fills everything, never submits
 *   node auto-apply-runner.js indeed --live     applies for real
 *   node auto-apply-runner.js wellfound [login|--live]
 *
 * Each run picks a random target of 10–25 applications (2 sites ≈ 20–50/day),
 * runs off-screen, and stops after the target or 100 minutes.
 */
const path = require('path');
const fs = require('fs');
const { CV, geminiKey } = require('./config'); // personal data from .env, injected into the console scripts
// exceljs is optional — if it's installed we write a real .xlsx alongside the CSV
let ExcelJS = null;
try { ExcelJS = require('exceljs'); } catch (e) {}
// stealth patches the fingerprint leaks reCAPTCHA uses to flag automation; falls back to plain playwright
let chromium;
try {
  const { addExtra } = require('playwright-extra');
  chromium = addExtra(require('playwright-core').chromium);
  chromium.use(require('puppeteer-extra-plugin-stealth')());
} catch (e) {
  ({ chromium } = require('playwright-core'));
}

// Page reloads (naukri clicking "Next") race the stealth plugin's CDP session and throw
// async rejections outside any await — swallow them so a normal navigation can't kill the run.
process.on('unhandledRejection', (e) => console.log(`[${new Date().toLocaleString()}] unhandledRejection (ignored): ${String(e && e.message || e).split('\n')[0]}`));
process.on('uncaughtException', (e) => console.log(`[${new Date().toLocaleString()}] uncaughtException (ignored): ${String(e && e.message || e).split('\n')[0]}`));

const SITE_ARG = process.argv[2];
const LOGIN_MODE = process.argv.includes('login');
const LIVE = process.argv.includes('--live');

const SITES = {
  indeed: {
    script: 'indeed-auto-apply.js',
    profile: '.indeed-chrome-profile',
    // sort=date → newest first; fromage=14 → only jobs posted in the last 14 days; no location filter
    searches: [
      'https://in.indeed.com/jobs?q=full+stack+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=software+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=backend+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=ai+engineer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=gen+ai+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=react+developer&sort=date&fromage=14',
      'https://in.indeed.com/jobs?q=node+js+developer&sort=date&fromage=14',
    ],
    loginUrl: 'https://in.indeed.com/account/login',
    injectOn: (url) => /indeed\./.test(url),
    // count both real submits and dry-run "would submit" so pacing works in both modes
    submittedRe: /application submitted|would click: "Submit/i,
    storeKey: 'autoApply', // localStorage key the console script uses (seen jobs + submit count)
  },
  wellfound: {
    script: 'wellfound-auto-apply.js',
    profile: '.wellfound-chrome-profile',
    searches: ['https://wellfound.com/jobs'],
    loginUrl: 'https://wellfound.com/login',
    injectOn: (url) => /wellfound\.com/.test(url),
    submittedRe: /application sent|DRY_RUN — would click/i,
    storeKey: null, // wellfound script keeps no localStorage state
    dailyCap: 50,
  },
  naukri: {
    script: 'naukri-auto-apply.js',
    // ponytail: own profile (copy of the refresh's login) so the long apply run never
    // collides with the hourly refresh on .naukri-chrome-profile. Re-copy if it logs out.
    profile: '.naukri-apply-profile',
    searches: [
      // freshest first: posted in the last day, CTC buckets from 15-25 L upward (the site script drops disclosed salaries under MIN_SALARY_LPA)
      'https://www.naukri.com/software-engineer-jobs?sort=f&jobAge=1&experience=3&ctcFilter=15to25&ctcFilter=25to50&ctcFilter=50to75',
      'https://www.naukri.com/software-engineer-jobs?experience=2',
      'https://www.naukri.com/backend-developer-jobs?experience=2',
      'https://www.naukri.com/node-js-developer-jobs?experience=2',
      'https://www.naukri.com/full-stack-developer-jobs?experience=2',
      'https://www.naukri.com/sde-jobs?experience=2',
      'https://www.naukri.com/ai-engineer-jobs?experience=2',
    ],
    loginUrl: 'https://www.naukri.com/nlogin/login',
    // inject only on search pages (…-jobs…), never into the job popup the script drives itself
    injectOn: (url) => /naukri\.com\/[^?]*-jobs/.test(url),
    submittedRe: /✅ applied|DRY_RUN — would click/,
    storeKey: 'autoApplyNaukri',
    dailyCap: 20,
  },
};

const site = SITES[SITE_ARG];
if (!site) {
  console.log('Usage: node auto-apply-runner.js <wellfound|naukri> [login|--live]');
  process.exit(1);
}

// Hard daily cap per site, tracked across runs in a state file — multiple logons in
// one day resume the count instead of restarting it, and stop dead at the cap.
const DAILY_CAP = site.dailyCap || 50;
const STATE_FILE = path.join(__dirname, `apply-state-${SITE_ARG}.json`);
const todayKey = new Date().toDateString();
let dayState = { date: todayKey, count: 0 };
try { const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8').replace(/^﻿/, '')); if (s.date === todayKey) dayState = s; } catch (e) {}
const bumpDayCount = () => { dayState.count++; try { fs.writeFileSync(STATE_FILE, JSON.stringify(dayState)); } catch (e) {} };
const TARGET = DAILY_CAP - dayState.count;
const MAX_RUNTIME_MS = 100 * 60 * 1000;
const IDLE_ROTATE_MS = 4 * 60 * 1000;

const log = (msg) => console.log(`[${new Date().toLocaleString()}] [${SITE_ARG}] ${msg}`);

// ======== CSV + XLSX log of every submitted application (created once, appended forever) ========
const CSV_FILE = path.join(__dirname, 'applications.csv');
const XLSX_FILE = path.join(__dirname, 'applications.xlsx');
const XLSX_COLUMNS = [
  { header: 'Date', key: 'date', width: 22 },
  { header: 'Site', key: 'site', width: 12 },
  { header: 'Role', key: 'role', width: 42 },
  { header: 'Company', key: 'company', width: 26 },
  { header: 'CTC/Salary', key: 'salary', width: 14 },
  { header: 'Skills', key: 'skills', width: 40 },
  { header: 'Job Link', key: 'link', width: 60 },
  { header: 'Job Description', key: 'jd', width: 80 },
];
const SKILLS = ['JavaScript', 'TypeScript', 'Python', 'Java', 'C++', 'React', 'Next.js', 'React Native', 'Node.js',
  'NestJS', 'Express', 'FastAPI', 'MongoDB', 'PostgreSQL', 'Redis', 'Neo4j', 'Kafka', 'Pub/Sub', 'GraphQL', 'WebSockets',
  'Microservices', 'Docker', 'Kubernetes', 'GCP', 'AWS', 'CI/CD', 'LangChain', 'LangGraph', 'Gemini', 'RAG', 'LLM',
  'GenAI', 'Machine Learning', 'MCP', 'Pinecone', 'FAISS'];
// whole-word match, so "Java" doesn't hit "JavaScript" and "RAG" doesn't hit "storage"
const matchSkills = (t) => SKILLS.filter((s) =>
  new RegExp('(^|[^a-z0-9])' + s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '($|[^a-z0-9])', 'i').test(t)).join('; ');
const csvRow = (vals) => vals.map((v) => '"' + String(v || '').replace(/"/g, '""').replace(/\s+/g, ' ').trim() + '"').join(',') + '\n';

// Append one row to applications.xlsx (opens → adds → saves). Safe to call after
// every submit; the file is a few KB so re-saving is fast.
async function appendXlsxRow(rowValues) {
  if (!ExcelJS) return;
  const wb = new ExcelJS.Workbook();
  let ws;
  if (fs.existsSync(XLSX_FILE)) {
    try { await wb.xlsx.readFile(XLSX_FILE); } catch (e) { /* corrupt/locked → start fresh */ }
    ws = wb.getWorksheet('Applications') || wb.addWorksheet('Applications');
  } else {
    ws = wb.addWorksheet('Applications');
  }
  if (ws.rowCount === 0) {
    ws.columns = XLSX_COLUMNS;
    ws.getRow(1).font = { bold: true };
    ws.views = [{ state: 'frozen', ySplit: 1 }]; // keep header visible while scrolling
    ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: XLSX_COLUMNS.length } };
  }
  ws.addRow(rowValues);
  await wb.xlsx.writeFile(XLSX_FILE);
}

function logApplication(job) {
  // one-time migration: archive a CSV written before the Job Link column existed
  if (fs.existsSync(CSV_FILE) && !fs.readFileSync(CSV_FILE, 'utf8').split('\n')[0].includes('Job Link')) {
    fs.renameSync(CSV_FILE, path.join(__dirname, 'applications-old.csv'));
  }
  if (!fs.existsSync(CSV_FILE)) {
    // ﻿ BOM so Excel renders ₹/– correctly
    fs.writeFileSync(CSV_FILE, '﻿' + csvRow(['Date', 'Site', 'Role', 'Company', 'CTC/Salary', 'Skills', 'Job Link', 'Job Description']));
  }
  const now = new Date().toLocaleString();
  fs.appendFileSync(CSV_FILE, csvRow([now, SITE_ARG, job.title, job.company, job.salary, job.skills, job.link, job.jd]));
  // fire-and-forget xlsx append — don't block the main loop if it takes a beat
  appendXlsxRow({ date: now, site: SITE_ARG, role: job.title, company: job.company,
    salary: job.salary, skills: job.skills, link: job.link, jd: job.jd })
    .catch((e) => log('XLSX write failed: ' + e.message));
}

// Patch the console script: our DRY_RUN flag, our per-run target, and a busy-guard
// so a second injection while one is still running becomes a no-op.
function buildInjection() {
  const raw = fs
    .readFileSync(path.join(__dirname, site.script), 'utf8')
    .replace(/DRY_RUN: true/, `DRY_RUN: ${!LIVE}`)
    .replace(/MAX_APPLICATIONS: \d+/, `MAX_APPLICATIONS: ${TARGET}`);
  // the console script reads its personal data from window.__APPLY_CONFIG (from .env),
  // so no PII lives in the injected script itself
  return `(async () => {
    if (window.__aaBusy) return; window.__aaBusy = true;
    window.__APPLY_CONFIG = ${JSON.stringify({ CV, geminiKey })};
    try { await ${raw}
    } finally { window.__aaBusy = false; }
  })()`;
}

(async () => {
  if (!LOGIN_MODE && TARGET <= 0) {
    log(`Daily cap of ${DAILY_CAP} applications already reached (${dayState.count} today) — exiting.`);
    return;
  }
  const ctx = await chromium.launchPersistentContext(path.join(__dirname, site.profile), {
    channel: 'chrome',
    headless: false, // bot checks block headless; headed + off-screen instead (same trick as naukri refresh)
    viewport: { width: 1280, height: 900 },
    args: [
      '--disable-blink-features=AutomationControlled',
      '--disable-backgrounding-occluded-windows', // keep timers full-speed while off-screen
      '--disable-renderer-backgrounding',
      '--disable-popup-blocking', // naukri script opens each job in a popup it controls
      ...(LOGIN_MODE ? [] : ['--window-position=100,80']),
    ],
  });
  const mainPage = ctx.pages()[0] || (await ctx.newPage());

  if (LOGIN_MODE) {
    await mainPage.goto(site.loginUrl, { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
    log('Chrome is open — log in to the site, then CLOSE the browser window. The session is saved automatically.');
    await new Promise((res) => ctx.on('close', res));
    log('Login window closed. Session saved. Now test with: node auto-apply-runner.js ' + SITE_ARG);
    return;
  }

  // Trusted-click bridge: Wellfound (and other React sites) gate their submit buttons on
  // event.isTrusted, so a synthetic dispatchEvent('click') from the injected script is
  // silently ignored. Playwright's page.mouse.click uses CDP, which produces trusted
  // events. Expose it so the injected script can request a REAL click at (x, y).
  await ctx.exposeBinding('__aaClickAt', async ({ page }, x, y) => {
    try {
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.up();
      return true;
    } catch (e) {
      return false;
    }
  });

  // Selector-based trusted click. More reliable than coordinates because Playwright's
  // locator.click() does actionability checks (stable, in viewport, not covered by an
  // overlay). Injected script tags its Send button with [data-aa-click="1"] and calls this.
  // The optional `force` flag skips actionability checks — needed for radios/checkboxes
  // whose native <input> is visually hidden behind a styled label.
  await ctx.exposeBinding('__aaClickSelector', async ({ page }, selector, opts) => {
    try {
      await page.locator(selector).first().click({ timeout: 5000, force: !!(opts && opts.force) });
      return { ok: true };
    } catch (e) {
      return { ok: false, error: e.message.split('\n')[0].slice(0, 200) };
    }
  });

  // Job details for the CSV/XLSX log, sent by the site script from the job's own overlay.
  // Scraping the page from here instead picks up the first card of the feed behind it.
  await ctx.exposeBinding('__aaJobDetails', (_source, d) => {
    if (!d) return;
    if (!pendingJob || (d.link && pendingJob.link !== d.link)) pendingJob = { title: d.title || '', link: d.link || '' };
    const jd = String(d.jd || '');
    Object.assign(pendingJob, {
      fromPage: true, company: d.company || '', salary: d.salary || '', jd: jd.slice(0, 1200),
      skills: matchSkills([pendingJob.title, d.listedSkills, jd].join(' ')),
    });
    log(`  details: company="${pendingJob.company}" salary="${pendingJob.salary}" skills="${pendingJob.skills}" jd=${jd.length} chars`);
  });

  log(`Starting. mode=${LIVE ? 'LIVE' : 'DRY RUN'} target=${TARGET} applications, max ${MAX_RUNTIME_MS / 60000} min`);
  // buildInjection() reads the script from disk each call, so any edits to the
  // site script take effect on the next page navigation without restarting node.
  const deadline = Date.now() + MAX_RUNTIME_MS;
  let submitted = 0;
  let lastActivity = Date.now();
  let searchIdx = 0;
  let pendingJob = null; // details of the job currently being applied to, for the CSV
  let feedExhausted = false; // site script reported it ran out of matching jobs on this search

  const isBusy = (p) => p.evaluate('!!window.__aaBusy').catch(() => false);

  function wire(page) {
    page.on('console', (msg) => {
      const text = msg.text();
      if (!/auto-apply/.test(text)) return;
      lastActivity = Date.now();
      const clean = text.replace(/%c\[auto-apply\]\s*\S*/, '').trim();
      log('  ' + clean.slice(0, 160));
      if (/All search pages exhausted/.test(clean)) feedExhausted = true;

      // snapshot the wizard whenever it can't proceed, so the blocking field is visible
      if (/no Continue\/Submit button found|no Send button found/.test(clean)) {
        page.screenshot({ path: path.join(__dirname, `blocked-step-${SITE_ARG}.png`) }).catch(() => {});
      }

      // "▶ Applying: <title> @ <company>" (wellfound) / "▶ Opening: <title>" (indeed)
      const m = clean.match(/▶ (?:Applying|Opening): (.+)/);
      if (m) {
        const [main, link, cardSalary] = m[1].split(' | ');
        const atParts = main.split(' @ ');
        const company = atParts.length > 1 ? atParts.pop() : ''; // company is after the LAST ' @ ' — titles may contain '@'
        const title = atParts.join(' @ ');
        pendingJob = { title: title.trim(), company: (company || '').replace(/^\?$/, '').trim(), link: (link || '').trim(), salary: (cardSalary || '').trim(), skills: '', jd: '' };
        // scrape details once the job pane/description has rendered
        setTimeout(() => {
          page.evaluate(() => {
            const q = (s) => document.querySelector(s)?.textContent?.trim() || '';
            return {
              company: (document.body.innerText.match(/Apply to (.{2,60})/) || [])[1]?.trim() ||
                q('[data-testid="inlineHeader-companyName"]') || q('[data-company-name]') || q('a[href^="/company/"]'),
              salary: q('#salaryInfoAndJobType') || q('[data-testid*="salary" i]') ||
                (document.body.innerText.match(/(?:₹|\$)\s?[\d,.]+(?:\s?-\s?(?:₹|\$)?[\d,.]+)?[^\n]{0,30}/) || [''])[0],
              jd: (q('#jobDescriptionText') || q('[class*="jobDescription" i]') || q('[class*="description" i]')).slice(0, 1200),
            };
          }).then((d) => {
            if (!d || !pendingJob || pendingJob.fromPage) return; // site script already sent exact details
            pendingJob.company = pendingJob.company || d.company;
            pendingJob.salary = pendingJob.salary || d.salary;
            pendingJob.jd = d.jd;
            pendingJob.skills = matchSkills(pendingJob.title + ' ' + d.jd);
          }).catch(() => {});
        }, SITE_ARG === 'indeed' ? 6000 : 2000); // indeed pane loads slower; wellfound modal closes fast
      }

      if (site.submittedRe.test(text)) {
        submitted++;
        log(`==> ${submitted}/${TARGET} this run (${dayState.count + 1}/${DAILY_CAP} today)`);
        if (LIVE) { // dry runs don't pollute the CSV or the daily count
          bumpDayCount();
          try { logApplication(pendingJob || { title: 'unknown' }); } catch (e) { log('CSV write failed: ' + e.message); }
        }
        pendingJob = null;
      }
    });
    page.on('load', async () => {
      if (!site.injectOn(page.url())) return;
      lastActivity = Date.now();
      // daily reset of the console script's submit counter (persists in localStorage)
      if (site.storeKey) {
        await page.evaluate(([key, today]) => {
          try {
            const s = JSON.parse(localStorage.getItem(key) || '{}');
            if (s.day !== today) {
              s.day = today; s.submitted = 0; s.applied = 0; s.seen = (s.seen || []).slice(-2000);
              localStorage.setItem(key, JSON.stringify(s));
            }
          } catch (e) {}
        }, [site.storeKey, new Date().toDateString()]).catch(() => {});
      }
      await page.evaluate(buildInjection()).catch(() => {}); // navigation mid-run is normal
    });
  }

  ctx.pages().forEach(wire);
  ctx.on('page', wire);

  await mainPage.goto(site.searches[0], { waitUntil: 'domcontentloaded', timeout: 60000 });
  // not logged in? every flow needs a session — bail with a clear message
  await mainPage.waitForTimeout(8000);
  const bodyText = await mainPage.evaluate('document.body.innerText.slice(0, 3000)').catch(() => '');
  if (/sign in|log in to continue|create an account|verify you are human/i.test(bodyText) && !/sign out/i.test(bodyText)) {
    log('WARNING: page looks logged-out or bot-checked. If runs keep finding 0 jobs, run: node auto-apply-runner.js ' + SITE_ARG + ' login');
  }
  await mainPage.evaluate(buildInjection()).catch(() => {});

  // Supervisor: re-inject the search tab when idle, close finished form tabs,
  // rotate searches on inactivity, stop on target/time.
  while (submitted < TARGET && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 45000));

    const pages = ctx.pages();
    let anyBusy = false;
    for (const p of pages) {
      if (await isBusy(p)) anyBusy = true;
      // finished smartapply/form tabs: close them so tabs don't pile up
      if (p !== mainPage && /smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
      // live mode: after submit the form tab returns to search — close that duplicate search tab
      if (p !== mainPage && site.injectOn(p.url()) && !/smartapply|\/apply/.test(p.url()) && !(await isBusy(p))) {
        await p.close().catch(() => {});
      }
    }

    if (!anyBusy) {
      // Re-injecting on an exhausted feed just rescans the same cards every 45s until the deadline.
      if (feedExhausted || Date.now() - lastActivity > IDLE_ROTATE_MS) {
        feedExhausted = false;
        searchIdx++;
        if (searchIdx >= site.searches.length) { log('All searches exhausted for today.'); break; }
        log(`Rotating to next search: ${site.searches[searchIdx]}`);
        await mainPage.goto(site.searches[searchIdx], { waitUntil: 'domcontentloaded', timeout: 60000 }).catch(() => {});
      } else {
        await mainPage.evaluate(buildInjection()).catch(() => {}); // continue with next job on this page
      }
    }
  }

  log(`Finished: ${submitted}/${TARGET} applications ${LIVE ? 'submitted' : 'simulated (dry run)'}.`);
  await ctx.close();
})().catch((e) => { log('FATAL: ' + e.message.split('\n')[0]); process.exit(1); });
