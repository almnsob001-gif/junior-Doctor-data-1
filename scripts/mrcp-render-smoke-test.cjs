const { chromium } = require('playwright');
const fs = require('fs');
const path = require('path');

const OUT = path.resolve('mrcp-render-test-output');
fs.mkdirSync(OUT, { recursive: true });
const report = {
  source: 'MRCP.Q.Banks.2026.-.2027.html',
  sourceSha256: '0a6ad30998da95d48d43c08c559821f09a79cc37b778690af4e10fe8bb72a16b',
  startedAt: new Date().toISOString(),
  checks: [],
  consoleErrors: [],
  pageErrors: [],
  failedRequests: [],
  samples: []
};

(async () => {
  const browser = await chromium.launch({ headless: true, args: ['--no-sandbox'] });
  const page = await browser.newPage({ viewport: { width: 1365, height: 1000 }, deviceScaleFactor: 1 });
  page.on('console', msg => { if (msg.type() === 'error') report.consoleErrors.push(msg.text()); });
  page.on('pageerror', err => report.pageErrors.push(String(err)));
  page.on('requestfailed', req => report.failedRequests.push({ url: req.url(), error: req.failure()?.errorText || 'failed' }));

  try {
    await page.goto('http://127.0.0.1:8765/mrcp-original.html', { waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => {
      const el = document.querySelector('#workspace');
      return el && !el.hidden && document.querySelector('#qBody')?.textContent?.trim();
    }, { timeout: 180000 });

    const initial = await page.evaluate(() => ({
      title: document.title,
      bank: document.querySelector('#menuStatus')?.textContent,
      module: document.querySelector('#moduleTitle')?.textContent,
      questionText: document.querySelector('#qBody')?.innerText?.slice(0, 250),
      options: document.querySelectorAll('#optionsBox .opt').length,
      questionCount: document.querySelector('#questionTotal')?.textContent,
      registryBanks: REGISTRY.length
    }));
    report.initialPage = initial;
    report.checks.push({ name: 'initial question and options rendered', pass: initial.options >= 2 && !!initial.questionText });

    // Inspect all original data chunks using the page's own decompressor and schema loader.
    const candidates = await page.evaluate(async () => {
      const found = { questionImage: null, explanationImage: null, richExplanation: null };
      for (const bank of REGISTRY) {
        const modules = bank.modules?.length ? bank.modules : [null];
        for (const module of modules) {
          let data;
          try { data = await getData(bank, module); } catch (e) { continue; }
          for (const q of data.questions || []) {
            const base = { bankKey: bank.key, module, questionId: q.id, question: String(q.q || q.qh || '').replace(/<[^>]*>/g, ' ').slice(0, 180), hasExplanation: Boolean((q.e || []).some(x => String(x || '').trim()) || q.eh || q.mergedExplanationHtml) };
            if (!found.questionImage && Array.isArray(q.imgs) && q.imgs.length) found.questionImage = { ...base, imageKeys: q.imgs.slice(0, 5) };
            const htmls = [...(q.eh || []), q.mergedExplanationHtml || '', q.qh || '', ...(q.oh || [])].filter(x => typeof x === 'string');
            if (!found.explanationImage && htmls.some(x => /<img\b/i.test(x))) found.explanationImage = { ...base, htmlImageCount: htmls.reduce((n, x) => n + ((x.match(/<img\b/gi) || []).length), 0) };
            if (!found.richExplanation && (q.mergedExplanationHtml || '').trim()) found.richExplanation = { ...base, mergedExplanationHtml: true };
            if (found.questionImage && found.explanationImage && found.richExplanation) return found;
          }
        }
      }
      return found;
    });
    report.candidateCoverage = candidates;

    async function renderSample(kind, candidate, viewport, index) {
      if (!candidate) {
        report.samples.push({ kind, pass: false, reason: 'No candidate found in original data.' });
        return;
      }
      await page.setViewportSize(viewport);
      await page.evaluate(async ({ key, module, id }) => {
        await openBank(key, module, true);
        const i = questions.findIndex(q => q.id === id);
        if (i < 0) throw new Error('Sample question not found after opening its source chunk.');
        renderQuestion(i, false, false);
      }, { key: candidate.bankKey, module: candidate.module, id: candidate.questionId });

      const before = await page.evaluate(() => ({
        question: document.querySelector('#qBody')?.innerText?.slice(0, 180),
        options: document.querySelectorAll('#optionsBox .opt').length,
        questionImages: [...document.querySelectorAll('img')].filter(img => { const r = img.getBoundingClientRect(); const s = getComputedStyle(img); return img.complete && img.naturalWidth >= 100 && img.naturalHeight >= 100 && r.width >= 100 && r.height >= 100 && s.display !== 'none' && s.visibility !== 'hidden'; }).map(img => ({ src: (img.currentSrc || img.src || '').slice(0, 100), complete: img.complete, width: img.naturalWidth, height: img.naturalHeight, rectWidth: Math.round(img.getBoundingClientRect().width), rectHeight: Math.round(img.getBoundingClientRect().height), alt: img.alt || '' })),
        sourceNotice: document.querySelector('#questionImages .source-notice')?.textContent || null
      }));
      if (before.options) await page.locator('#optionsBox .opt').first().click();
      await page.waitForTimeout(350);
      const after = await page.evaluate(() => ({
        explanationText: document.querySelector('#generalExplanation')?.innerText?.slice(0, 260) || '',
        explanationImages: [...document.querySelectorAll('#generalExplanation img, #generalExplanation svg.source-token')].map(img => ({
          tag: img.tagName, complete: img.tagName === 'IMG' ? img.complete : true,
          width: img.tagName === 'IMG' ? img.naturalWidth : null,
          height: img.tagName === 'IMG' ? img.naturalHeight : null,
          alt: img.getAttribute('alt') || ''
        })),
        optionFeedback: Boolean(document.querySelector('#optionsBox .opt.correct, #optionsBox .opt.wrong, #optionsBox .opt.reviewed'))
      }));
      const shot = path.join(OUT, kind + '-' + index + '.png');
      await page.screenshot({ path: shot, fullPage: true });
      const brokenQuestionImages = before.questionImages.filter(x => !x.complete || x.width < 1 || x.height < 1).length;
      const brokenExplanationImages = after.explanationImages.filter(x => x.tag === 'IMG' && (!x.complete || x.width < 1 || x.height < 1)).length;
      const pass = before.options >= 2 && (kind !== 'question-image' || (before.questionImages.length > 0 && brokenQuestionImages === 0)) &&
        (kind !== 'explanation-image' || (after.explanationImages.length > 0 && brokenExplanationImages === 0)) &&
        after.optionFeedback;
      report.samples.push({ kind, viewport, candidate, before, after, screenshot: shot, pass });
      report.checks.push({ name: kind + ' sample rendered', pass });
    }

    await renderSample('question-image', candidates.questionImage, { width: 1365, height: 1000 }, 1);
    await renderSample('explanation-image', candidates.explanationImage, { width: 390, height: 844 }, 1);
    await renderSample('rich-explanation', candidates.richExplanation, { width: 390, height: 844 }, 1);

    // Also test responsive layout of the initial view without changing stored user data.
    await page.evaluate(() => { try { localStorage.clear(); } catch (_) {} });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 120000 });
    await page.waitForFunction(() => document.querySelector('#workspace') && !document.querySelector('#workspace').hidden, { timeout: 180000 });
    const mobile = await page.evaluate(() => ({
      viewport: { width: innerWidth, height: innerHeight },
      documentWidth: document.documentElement.scrollWidth,
      questionWidth: document.querySelector('#questionCard')?.getBoundingClientRect().width || 0,
      options: document.querySelectorAll('#optionsBox .opt').length
    }));
    report.mobileLayout = mobile;
    report.checks.push({ name: 'mobile viewport has no horizontal overflow', pass: mobile.documentWidth <= mobile.viewport.width + 2 });

  } catch (error) {
    report.fatalError = String(error?.stack || error);
  } finally {
    report.finishedAt = new Date().toISOString();
    report.summary = {
      passed: report.checks.filter(x => x.pass).length,
      failed: report.checks.filter(x => !x.pass).length,
      checks: report.checks.length,
      consoleErrors: report.consoleErrors.length,
      pageErrors: report.pageErrors.length,
      failedRequests: report.failedRequests.length
    };
    fs.writeFileSync(path.join(OUT, 'MRCP_REAL_BROWSER_RENDER_REPORT.json'), JSON.stringify(report, null, 2));
    fs.writeFileSync(path.join(OUT, 'MRCP_REAL_BROWSER_RENDER_REPORT.txt'),
      'MRCP REAL BROWSER RENDER TEST\\n' +
      JSON.stringify(report.summary, null, 2) + '\\n\\n' +
      report.checks.map(x => (x.pass ? 'PASS ' : 'FAIL ') + x.name).join('\\n') + '\\n\\n' +
      'Fatal error: ' + (report.fatalError || 'none') + '\\n' +
      'Page errors: ' + report.pageErrors.join(' | ') + '\\n' +
      'Console errors: ' + report.consoleErrors.slice(0, 30).join(' | ') + '\\n');
    await browser.close();
  }
  if (report.fatalError || report.summary.failed) process.exitCode = 1;
})();
