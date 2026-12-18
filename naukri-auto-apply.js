/**
 * Naukri Auto-Apply — personal data loaded from .env
 * =====================================
 * Injected by auto-apply-runner.js into a Naukri search-results page
 * (https://www.naukri.com/<keyword>-jobs…). For each matching card it opens the
 * job in a popup tab, clicks Naukri's own "Apply" button, answers the recruiter
 * chatbot questions it recognises, and confirms the application went through.
 *
 * NOTES:
 * - Jobs that only offer "Apply on company site" are skipped.
 * - A chatbot question the answer bank doesn't recognise is never guessed: the
 *   application is left unfinished and the question is logged so it can be added.
 * - DRY_RUN stops before the Apply click, so the chatbot flow only runs live.
 * - Auto-applying may violate Naukri's ToS and can get an account restricted.
 *   Use at your own risk.
 */
(async function naukriAutoApply() {
  'use strict';

  // Personal data is injected by the runner from .env (window.__APPLY_CONFIG); nothing PII is hard-coded here.
  const __CFG = (typeof window !== 'undefined' && window.__APPLY_CONFIG) || {};

  // ======================= CONFIG =======================
  const CONFIG = {
    DRY_RUN: true,             // true = open each job but never click Apply. The runner flips this for --live.
    MAX_APPLICATIONS: 20,      // per run (runner overrides with the daily cap minus today's count)
    MIN_DELAY_MS: 15000,       // wait between applications (randomized between min/max)
    MAX_DELAY_MS: 40000,
    MAX_PAGES: 5,              // result pages to walk per search before moving to the next search
    MAX_MIN_EXPERIENCE: 3,     // skip cards whose minimum required experience is above this (years)
    MIN_SALARY_LPA: Number((__CFG.CV || {}).minSalaryLPA) || 0, // skip cards whose DISCLOSED top salary is below this (MIN_SALARY_LPA in .env)
    geminiKey: __CFG.geminiKey || '',

    // Job titles to apply to (case-insensitive substring match on the job title)
    TITLE_KEYWORDS: [
      'full stack', 'fullstack', 'full-stack', 'mern', 'backend', 'back end',
      'software engineer', 'software developer', 'software development engineer',
      'application developer', 'web developer', 'ai engineer', 'ai developer', 'ml engineer',
      'node', 'javascript', 'typescript', 'python', 'sde', 'member of technical staff', 'mts',
      'platform engineer', 'product engineer', 'java developer', 'golang', 'programmer'
    ],
    // Skip jobs whose title contains any of these (plain text = substring, /regex/ = pattern on the lower-cased title)
    TITLE_BLOCKLIST: [
      'senior', 'principal', 'director', 'manager', 'lead', 'architect', 'head',
      /\bsr\b/, /(?<!technical )\bstaff\b/, 'distinguished',
      'data engineer', 'qa', 'test', 'intern', 'trainee', 'fresher', 'designer', 'sales', 'marketing',
      'teacher', 'trainer', 'tutor', 'faculty', 'android', 'ios', 'flutter', 'robotics', 'content',
      'php', 'wordpress', '.net', 'dot net', 'salesforce', 'sap', 'support'
    ],
  };

  // ======================= CV DATA (from .env via the runner) =======================
  const CV = __CFG.CV || {
    name: '', email: '', phone: '', location: '', currentRole: '', company: '', education: '',
    yearsOfExperience: '', skills: '', highlights: [], noticePeriod: '', currentCTC: '', expectedCTC: '',
    dob: '', gender: '', workAuth: '', github: '', linkedin: '', portfolio: '',
  };
  const YEARS = (String(CV.yearsOfExperience).match(/\d+(?:\.\d+)?/) || ['0'])[0]; // "2+ years…" → "2"
  const CITY = (CV.location || '').split(',')[0].trim();
  const MY_SKILLS = (CV.skills || '').toLowerCase().split(',').map((s) => s.trim()).filter(Boolean);

  // ============== CHATBOT QUESTION → ANSWER ==============
  // First pattern that matches wins. Answers are short on purpose: the chatbot takes
  // a number, a word, or one of its own options. null = not recognised → never guessed.
  function answerFor(question) {
    const q = question.toLowerCase();
    const skillExp = q.match(/(?:years?|yrs?|experience|exp)\b.*?\b(?:in|with|on|of|using)\s+([a-z0-9.+#/ -]{2,40}?)\s*(?:\?|$|\(|,| do you| have you)/);
    const rules = [
      [/notice period|how soon can you join|when can you join|joining time/, CV.noticePeriod],
      [/current .{0,25}(ctc|salary|compensation|package)|(ctc|salary|package) .{0,15}current/, CV.currentCTC],
      [/(expected|desired|expectation) .{0,25}(ctc|salary|compensation|package)|(ctc|salary) .{0,15}expect/, CV.expectedCTC],
      [/total .{0,20}(experience|exp)\b|overall .{0,20}experience|years of (work |professional |relevant )?experience do you have\??$/, YEARS],
      [/date of birth|\bdob\b/, CV.dob],
      [/gender/, CV.gender],
      [/current (location|city)|where are you (based|located)|currently (located|residing|based)|which city/, CITY],
      [/relocat|willing to (work|move|travel|shift)|comfortable (with|working|to)|open to (work|relocat|hybrid|onsite)|work from office|okay with|ok with|are you (fine|available)|can you join|immediate joiner/, 'Yes'],
      [/current (company|employer|organi[sz]ation)/, CV.company],
      [/current (designation|role|title)/, (CV.currentRole || '').split(' at ')[0]],
      [/highest (qualification|education)|education|degree/, CV.education],
      [/linkedin/, CV.linkedin],
      [/github/, CV.github],
      [/e-?mail/, CV.email],
      [/phone|mobile|contact number/, CV.phone],
      [/full name|your name/, CV.name],
    ];
    for (const [pattern, answer] of rules) if (pattern.test(q) && answer) return String(answer);
    // "How many years of experience do you have in <skill>?" — total years for a skill I list, 0 otherwise
    if (skillExp && /how many|years|yrs/.test(q)) {
      const skill = skillExp[1].trim();
      return MY_SKILLS.some((s) => s === skill || s.includes(skill) || skill.includes(s)) ? YEARS : '0';
    }
    return null;
  }

  async function geminiAnswer(question, options) {
    if (!CONFIG.geminiKey) return null;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent?key=${CONFIG.geminiKey}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            contents: [{ parts: [{ text:
              `You are answering a recruiter chatbot question on a job application on my behalf. Reply with ONLY the answer: a number, a few words, or exactly one of the options if options are given. Use only facts from my CV; if the CV does not contain the answer, reply UNKNOWN.\n\nMy CV:\n${JSON.stringify(CV)}\n\nQuestion: ${question}${options.length ? `\nOptions: ${options.join(' | ')}` : ''}` }] }],
          }),
        }
      );
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text?.trim();
      return text && !/^unknown/i.test(text) ? text : null;
    } catch (e) {
      log('Gemini call failed:', e.message);
      return null;
    }
  }

  // ======================= HELPERS =======================
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const humanDelay = () => sleep(CONFIG.MIN_DELAY_MS + Math.random() * (CONFIG.MAX_DELAY_MS - CONFIG.MIN_DELAY_MS));
  const log = (...a) => console.log('%c[auto-apply]', 'color:#0a84ff;font-weight:bold', ...a);
  const shown = (el) => !!el && el.getClientRects().length > 0;
  const norm = (s) => (s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

  async function waitFor(fn, timeoutMs = 8000, pollMs = 300) {
    const end = Date.now() + timeoutMs;
    while (Date.now() < end) {
      let res = null;
      try { res = fn(); } catch (e) { /* popup mid-navigation */ }
      if (res) return res;
      await sleep(pollMs);
    }
    return null;
  }

  // React-controlled inputs ignore plain .value writes — use the native setter + input event.
  function setValue(el, value) {
    const win = el.ownerDocument.defaultView;
    if (el.isContentEditable) {
      el.focus();
      el.textContent = value;
    } else {
      const proto = el.tagName === 'TEXTAREA' ? win.HTMLTextAreaElement.prototype : win.HTMLInputElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, value);
    }
    el.dispatchEvent(new win.Event('input', { bubbles: true }));
    el.dispatchEvent(new win.Event('change', { bubbles: true }));
  }

  const titleOk = (t) => {
    const lower = t.toLowerCase();
    return CONFIG.TITLE_KEYWORDS.some((k) => lower.includes(k)) &&
           !CONFIG.TITLE_BLOCKLIST.some((k) => (k instanceof RegExp ? k.test(lower) : lower.includes(k)));
  };

  // Seen jobs: live runs remember them across days (localStorage, the runner trims/reset counters daily);
  // dry runs only for this tab, so a rehearsal doesn't make the real run skip those jobs.
  const STORE_KEY = 'autoApplyNaukri';
  const store = CONFIG.DRY_RUN ? sessionStorage : localStorage;
  let state = {};
  try { state = JSON.parse(store.getItem(STORE_KEY) || '{}'); } catch (e) {}
  const seen = new Set(Array.isArray(state.seen) ? state.seen : []);
  const rememberSeen = (id) => {
    seen.add(id);
    try { store.setItem(STORE_KEY, JSON.stringify({ ...state, seen: [...seen].slice(-3000) })); } catch (e) {}
  };

  // ======================= SEARCH RESULTS =======================
  function findCards() {
    return [...document.querySelectorAll('.srp-jobtuple-wrapper')].map((card) => {
      const link = card.querySelector('a.title');
      const exp = card.querySelector('.expwdth')?.textContent.trim() || '';
      return {
        id: card.getAttribute('data-job-id') || (link?.href.match(/-(\d{9,})(?:\?|$)/) || [])[1] || link?.href || '',
        href: link?.href || '',
        title: link?.textContent.trim() || '',
        company: card.querySelector('.comp-name')?.textContent.trim() || '',
        salary: card.querySelector('.sal-wrap span[title], .sal span, .sal')?.textContent.trim() || '',
        minExp: Number((exp.match(/\d+/) || ['0'])[0]),
        exp,
      };
    }).map((j) => {
      // "3.5-7 Lacs P.A." → 7; "Not disclosed" → null (kept: most cards hide the salary)
      const nums = /lac|lpa/i.test(j.salary) ? (j.salary.match(/\d+(?:\.\d+)?/g) || []).map(Number) : [];
      return { ...j, maxSalary: nums.length ? Math.max(...nums) : null };
    }).filter((j) => j.href && j.title);
  }

  // ======================= ONE JOB (in its popup tab) =======================
  const SUCCESS_RE = /successfully applied|you have applied|application (has been )?(sent|submitted)|applied to \d+ job|applied successfully/i;

  function isApplied(w) {
    const doc = w.document;
    return /saveApply|\/myapply\//i.test(w.location.href) ||
      shown(doc.querySelector('#already-applied, [class*="already-applied" i]')) ||
      SUCCESS_RE.test((doc.querySelector('[class*="apply-message" i], [class*="applied" i], [class*="success" i]')?.textContent) || '');
  }

  const chatDrawer = (doc) => [...doc.querySelectorAll('[class*="chatbot" i][class*="drawer" i], [class*="chatbot_Drawer" i], [class*="chatbot_MessageContainer" i]')]
    .filter(shown).pop() || null;

  // Answer the recruiter chatbot until the application is confirmed.
  // Returns true (applied), or false after logging why it stopped.
  async function runChatbot(w) {
    const doc = w.document;
    let lastQuestion = '';
    let repeats = 0;
    for (let round = 0; round < 15; round++) {
      await sleep(1500);
      if (isApplied(w)) return true;
      const drawer = chatDrawer(doc);
      if (!drawer) { if (round >= 3) break; continue; }

      const question = ([...drawer.querySelectorAll('[class*="botMsg" i], [class*="bot-msg" i], [class*="botItem" i]')]
        .map((e) => e.innerText.trim()).filter(Boolean).pop() || '').replace(/\s+/g, ' ');
      if (!question) continue;
      if (question === lastQuestion && ++repeats >= 2) {
        log(`  ⚠ chatbot did not accept the answer to: "${question.slice(0, 90)}" — leaving unfinished`);
        return false;
      }
      if (question !== lastQuestion) repeats = 0;
      lastQuestion = question;

      // What kind of answer does it want?
      const radios = [...drawer.querySelectorAll('input[type="radio"]')];
      const checks = [...drawer.querySelectorAll('input[type="checkbox"]')];
      const chips = [...drawer.querySelectorAll('[class*="chip" i]')].filter((c) => shown(c) && c.children.length <= 1 && c.textContent.trim());
      const labelOf = (inp) => (inp.closest('label') || (inp.id && doc.querySelector(`label[for="${inp.id}"]`)) || inp.parentElement);
      const choices = radios.length ? radios.map(labelOf) : checks.length ? checks.map(labelOf) : chips;
      const choiceTexts = choices.map((c) => c.textContent.trim());

      let answer = answerFor(question);
      if (answer == null) answer = await geminiAnswer(question, choiceTexts);
      if (answer == null) {
        log(`  ❓ unknown chatbot question — leaving unfinished: "${question.slice(0, 110)}"${choiceTexts.length ? ` [options: ${choiceTexts.join(' | ').slice(0, 120)}]` : ''}`);
        return false;
      }

      if (choices.length) {
        const a = norm(answer);
        const pick =
          choices.find((c) => norm(c.textContent) === a) ||
          choices.find((c) => norm(c.textContent).includes(a) || (norm(c.textContent) && a.includes(norm(c.textContent)))) ||
          (a === 'yes' ? choices.find((c) => /^(yes|ok|sure)/i.test(c.textContent.trim())) : null);
        if (!pick) {
          log(`  ❓ no option matches "${answer}" for: "${question.slice(0, 80)}" [options: ${choiceTexts.join(' | ').slice(0, 120)}] — leaving unfinished`);
          return false;
        }
        pick.click();
        log(`  ☑ "${question.slice(0, 60)}" → ${pick.textContent.trim().slice(0, 40)}`);
      } else {
        const input = [...drawer.querySelectorAll('[contenteditable="true"], textarea, input[type="text"], input[type="number"], input[type="tel"], input:not([type])')].filter(shown).pop();
        if (!input) {
          log(`  ⚠ no input found for chatbot question: "${question.slice(0, 90)}" — leaving unfinished`);
          return false;
        }
        setValue(input, answer);
        log(`  ✍ "${question.slice(0, 60)}" → ${String(answer).slice(0, 40)}`);
      }

      await sleep(600);
      const send = [...drawer.querySelectorAll('[class*="sendMsg" i], [class*="send" i], button')]
        .filter((b) => shown(b) && (/sendMsg/i.test(String(b.className)) || /^(save|send|submit|next|continue)$/i.test(b.textContent.trim()))).pop();
      if (send) send.click();
    }
    if (isApplied(w)) return true;
    log('  ⚠ chatbot flow did not reach a confirmation — NOT counting as applied');
    return false;
  }

  async function applyToJob(job) {
    const w = window.open(job.href, 'aaNaukriJob');
    if (!w) { log('  ⚠ popup was blocked — skipping'); return false; }
    try {
      const ready = await waitFor(() => w.document.readyState !== 'loading' && w.document.querySelector('h1') &&
        (w.document.querySelector('#apply-button, #company-site-button, #already-applied') || /applied/i.test(w.document.body.innerText.slice(0, 4000))), 20000);
      if (!ready) { log('  ⚠ job page did not load — skipping'); return false; }
      await sleep(1500);
      const doc = w.document;

      // details for the CSV/XLSX log, read from the job's own page
      if (typeof window.__aaJobDetails === 'function') {
        window.__aaJobDetails({
          link: job.href, title: job.title,
          company: job.company, // the job page appends rating + review count to the name
          salary: doc.querySelector('[class*="jhc__salary"]')?.textContent.trim() || job.salary,
          jd: (doc.querySelector('[class*="JDC__dang-inner-html"], [class*="job-desc-container"]')?.innerText || '').trim(),
          listedSkills: [...doc.querySelectorAll('[class*="key-skill"] a, [class*="key-skill"] span')].map((e) => e.textContent.trim()).filter(Boolean).join(', '),
        });
      }

      if (isApplied(w)) { log('  ⏭ already applied — skipping'); return null; }
      const applyBtn = [...doc.querySelectorAll('#apply-button, button[class*="apply-button" i]')].find(shown);
      if (!applyBtn) {
        log(doc.querySelector('#company-site-button') ? '  ⏭ "Apply on company site" only — skipping' : '  ⚠ no Apply button found — skipping');
        return null;
      }
      if (CONFIG.DRY_RUN) {
        log('  🔍 DRY_RUN — would click:', applyBtn.textContent.trim());
        return true;
      }

      applyBtn.click();
      log('  ⏳ clicked Apply, waiting for confirmation or questions...');
      const next = await waitFor(() => (isApplied(w) ? 'applied' : chatDrawer(w.document) ? 'chatbot' : null), 12000);
      if (next === 'chatbot') log('  💬 recruiter questions opened');
      const ok = next === 'applied' || (next === 'chatbot' && await runChatbot(w));
      if (!next) log('  ❌ clicked Apply but nothing confirmed it — NOT counting as applied');
      if (ok) log('  ✅ applied (confirmed)');
      return ok;
    } catch (e) {
      log('  ⚠ lost access to the job tab (redirected off Naukri?) — skipping:', String(e.message || e).slice(0, 80));
      return false;
    } finally {
      try { w.close(); } catch (e) {}
    }
  }

  // ======================= MAIN LOOP =======================
  let applied = 0;
  log(`Starting. DRY_RUN=${CONFIG.DRY_RUN}, max=${CONFIG.MAX_APPLICATIONS}`);
  await sleep(4000); // result cards render after load

  const cards = findCards();
  const jobs = cards.filter((j) => !seen.has(j.id) && titleOk(j.title) && j.minExp <= CONFIG.MAX_MIN_EXPERIENCE &&
    (j.maxSalary == null || j.maxSalary >= CONFIG.MIN_SALARY_LPA));
  log(`(this page: ${cards.length} job cards found, ${jobs.length} match filters` +
      (cards.length && !jobs.length ? ` — sample titles: ${cards.slice(0, 3).map((j) => `"${j.title}" (${j.exp})`).join(', ')}` : '') + ')');

  for (const job of jobs) {
    if (applied >= CONFIG.MAX_APPLICATIONS) break;
    rememberSeen(job.id);
    log(`▶ Applying: ${job.title} @ ${job.company || '?'} | ${job.href} | ${job.salary || ''}`);
    const result = await applyToJob(job); // true = applied, false = tried and failed, null = nothing to click
    if (result) {
      applied++;
      log(`  progress: ${applied}/${CONFIG.MAX_APPLICATIONS}`);
    }
    if (result === null) await sleep(3000 + Math.random() * 3000); // only browsed the page
    else await humanDelay();
  }

  if (applied >= CONFIG.MAX_APPLICATIONS) {
    log(`Finished. ${CONFIG.DRY_RUN ? 'DRY RUN — nothing was actually sent.' : `Applied to ${applied} jobs.`}`);
    return;
  }

  // Page done → next results page (a full navigation: the runner re-injects this script there).
  const pageNo = Number((location.pathname.match(/-jobs-(\d+)$/) || [])[1] || 1);
  const nextLink = [...document.querySelectorAll('[class*="pagination" i] a')]
    .find((a) => /^next$/i.test(a.textContent.trim()) && a.getAttribute('href') && !/disabled/i.test(String(a.className)));
  if (nextLink && pageNo < CONFIG.MAX_PAGES) {
    log(`🌐 Moving to results page ${pageNo + 1}`);
    nextLink.click();
    return;
  }
  log('All search pages exhausted. Done.');
})();
