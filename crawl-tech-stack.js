#!/usr/bin/env node
// Generic tech-stack detector — dictionary-driven, no hard-coded business rules.
//
// Usage:
//   node crawl-tech-stack.js <url1> [url2 ...] [--options]
//   node crawl-tech-stack.js --fixtures examples/ladder-4-fixtures.json
//
// Options:
//   --dictionary <path>     Path to dictionary JSON  (default: dictionaries/ladder-4.json)
//   --fixtures <path>       Read URLs from a JSON file with { "urls": [...] }
//   --headless              Force Playwright on every URL (skip fast-path fetch)
//   --no-headless           Disable Playwright escalation entirely
//   --gtm                   For every GTM container detected, fetch it and scan for pixel IDs
//   --wait-selector <sel>   Playwright: wait for this selector before reading content
//   --wait-timeout <ms>     Playwright timeout (default 30000)
//   --output-dir <path>     Where to write per-URL JSON (default ./output)
//   --quiet                 Suppress per-URL stderr logging

import { request } from 'undici';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve, isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  runFingerprints,
  runExtractors,
  collectRawScripts,
  fetchGtmContainer,
  applyOutreachRules,
} from './engine.js';

const __dirname = dirname(fileURLToPath(import.meta.url));

const UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

const SPA_INDICATORS = [
  /<div id="root">\s*<\/div>/i,
  /<div id="app">\s*<\/div>/i,
  /<div id="__next">\s*<\/div>/i,
];

function parseArgs(argv) {
  const opts = {
    urls: [],
    dictionary: 'dictionaries/ladder-4.json',
    fixtures: null,
    forceHeadless: false,
    noHeadless: false,
    gtm: false,
    waitSelector: null,
    waitTimeoutMs: 30000,
    outputDir: 'output',
    quiet: false,
  };
  const a = [...argv];
  while (a.length) {
    const t = a.shift();
    if (t === '--dictionary') opts.dictionary = a.shift();
    else if (t === '--fixtures') opts.fixtures = a.shift();
    else if (t === '--headless') opts.forceHeadless = true;
    else if (t === '--no-headless') opts.noHeadless = true;
    else if (t === '--gtm') opts.gtm = true;
    else if (t === '--wait-selector') opts.waitSelector = a.shift();
    else if (t === '--wait-timeout') opts.waitTimeoutMs = Number(a.shift());
    else if (t === '--output-dir') opts.outputDir = a.shift();
    else if (t === '--quiet') opts.quiet = true;
    else if (t.startsWith('--')) throw new Error(`Unknown flag: ${t}`);
    else opts.urls.push(t);
  }
  return opts;
}

function resolvePath(p) {
  return isAbsolute(p) ? p : resolve(__dirname, p);
}

async function fetchHtml(url) {
  const res = await request(url, {
    method: 'GET',
    headers: {
      'User-Agent': UA,
      'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      'Accept-Language': 'en-US,en;q=0.5',
    },
    maxRedirections: 5,
  });
  const body = await res.body.text();
  return { status: res.statusCode, body, headers: res.headers };
}

function looksLikeSPA(html) {
  if (html.length < 5000) return true;
  return SPA_INDICATORS.some((re) => re.test(html));
}

async function fetchWithPlaywright(url, { waitSelector, waitTimeoutMs }) {
  const { chromium } = await import('playwright');
  const browser = await chromium.launch({ headless: true });
  try {
    const ctx = await browser.newContext({ userAgent: UA });
    const page = await ctx.newPage();
    await page.goto(url, { waitUntil: 'domcontentloaded', timeout: waitTimeoutMs });

    if (waitSelector) {
      try { await page.waitForSelector(waitSelector, { timeout: waitTimeoutMs }); }
      catch { /* selector didn't appear — continue with what we have */ }
    }

    // Wait for content size to stabilize (handles deferred-bootstrap SPAs like Boulevard widgets).
    let prevSize = 0;
    for (let i = 0; i < 6; i++) {
      await page.waitForTimeout(800);
      const size = (await page.content()).length;
      if (size === prevSize) break;
      prevSize = size;
    }

    const body = await page.content();
    return { status: 200, body, headers: {}, renderedBy: 'playwright' };
  } finally {
    await browser.close();
  }
}

async function analyze(url, dictionary, opts) {
  const startedAt = Date.now();
  let res, renderedBy = 'fetch';

  try {
    if (opts.forceHeadless) {
      res = await fetchWithPlaywright(url, opts);
      renderedBy = 'playwright-forced';
    } else {
      res = await fetchHtml(url);
    }
  } catch (err) {
    return { url, error: `fetch_failed: ${err.message}`, fetchedAt: new Date().toISOString() };
  }

  if (!opts.forceHeadless && !opts.noHeadless && looksLikeSPA(res.body)) {
    try {
      const playwrightRes = await fetchWithPlaywright(url, opts);
      res = playwrightRes;
      renderedBy = 'playwright-escalated';
    } catch (err) {
      renderedBy = 'fetch-spa-shell';
      // Continue with what fetch gave us; partial result is better than nothing.
      res.spaFallbackError = err.message;
    }
  }

  const byCategory = runFingerprints(res.body, dictionary);
  const embeddedJsonMetadata = runExtractors(res.body, dictionary);
  const rawScripts = collectRawScripts(res.body);

  // Optional: drill into GTM containers
  const gtmContainerScans = [];
  if (opts.gtm) {
    const gtmHits = byCategory.analytics?.filter((e) => e.name === 'Google Tag Manager') || [];
    for (const hit of gtmHits) {
      const id = hit.config?.containerId;
      if (!id) continue;
      const scan = await fetchGtmContainer(id, fetchHtml);
      gtmContainerScans.push(scan);
    }
  }

  const verticalSaas = {
    primaryBooking: byCategory.bookingPlatform?.[0]?.name || null,
    primaryPayment: byCategory.paymentGateway?.[0]?.name || null,
  };

  const outreachHooks = applyOutreachRules(dictionary, byCategory, embeddedJsonMetadata);

  return {
    url,
    fetchedAt: new Date().toISOString(),
    renderedBy,
    httpStatus: res.status,
    elapsedMs: Date.now() - startedAt,
    htmlLength: res.body.length,
    dictionary: dictionary.name,
    verticalSaas,
    techStackByCategory: byCategory,
    embeddedJsonMetadata,
    gtmContainerScans: gtmContainerScans.length ? gtmContainerScans : undefined,
    rawScripts: {
      externalCount: rawScripts.externalScripts.length,
      external: rawScripts.externalScripts,
      inlineCount: rawScripts.inlineScriptPreviews.length,
      inlinePreviews: rawScripts.inlineScriptPreviews.slice(0, 20),
    },
    outreachHooks,
    spaFallbackError: res.spaFallbackError,
  };
}

function domainSlug(url) {
  try {
    const u = new URL(url);
    const base = u.hostname.replace(/^www\./, '').replace(/[^a-z0-9.-]/gi, '_');
    const pathPart = u.pathname && u.pathname !== '/' ? '_' + u.pathname.replace(/[^a-z0-9]/gi, '_').slice(0, 40) : '';
    return base + pathPart;
  } catch {
    return url.replace(/[^a-z0-9]/gi, '_').slice(0, 80);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));

  const dictPath = resolvePath(opts.dictionary);
  const dictionary = JSON.parse(await readFile(dictPath, 'utf8'));

  let urls = opts.urls;
  if (opts.fixtures) {
    const fixPath = resolvePath(opts.fixtures);
    const fixData = JSON.parse(await readFile(fixPath, 'utf8'));
    urls = [...urls, ...(fixData.urls || [])];
  }
  if (!urls.length) {
    console.error('Usage: node crawl-tech-stack.js <url1> [url2 ...] [--dictionary path] [--fixtures path]');
    process.exit(1);
  }

  const outputDir = resolvePath(opts.outputDir);
  await mkdir(outputDir, { recursive: true });

  const results = [];
  for (const url of urls) {
    if (!opts.quiet) process.stderr.write(`→ ${url}\n`);
    const result = await analyze(url, dictionary, opts);
    results.push(result);
    const path = join(outputDir, `${domainSlug(url)}.json`);
    await writeFile(path, JSON.stringify(result, null, 2));
    if (!opts.quiet) {
      const cats = Object.keys(result.techStackByCategory || {}).length;
      const ext = result.rawScripts?.externalCount ?? 0;
      const hooks = result.outreachHooks?.length ?? 0;
      process.stderr.write(`  ${result.renderedBy || 'error'} · ${result.elapsedMs ?? '-'}ms · ${cats} categories · ${ext} external scripts · ${hooks} hooks\n`);
    }
  }
  console.log(JSON.stringify(results, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
