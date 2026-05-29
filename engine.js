// Generic detection engine. Reads dictionary JSON; emits structured result.
// Has no domain knowledge — everything use-case-specific lives in dictionaries/*.json.

import { load as loadCheerio } from 'cheerio';

function compilePatterns(rule) {
  return rule.patterns.map((p) => {
    try { return new RegExp(p, 'i'); }
    catch { return null; }
  }).filter(Boolean);
}

export function runFingerprints(html, dictionary) {
  const $ = loadCheerio(html);
  const byCategory = {};
  for (const rule of dictionary.fingerprints) {
    const regexes = compilePatterns(rule);
    const matched = regexes.some((re) => re.test(html));
    if (!matched) continue;

    const entry = { name: rule.name };

    if (rule.extractRegex) {
      try {
        const m = html.match(new RegExp(rule.extractRegex));
        if (m && m[1]) {
          const value = (rule.extractPrefix || '') + m[1];
          entry.config = { [rule.extractField]: value };
        } else if (rule.configFlagIfMissingExtract) {
          entry.config = { [rule.configFlagIfMissingExtract]: false, [rule.extractField]: null };
        }
      } catch { /* swallow */ }
    }

    if (entry.config && rule.configFlagIfMissingExtract && entry.config[rule.extractField]) {
      entry.config[rule.configFlagIfMissingExtract] = true;
    }

    (byCategory[rule.category] ||= []).push(entry);
  }
  return byCategory;
}

export function runExtractors(html, dictionary) {
  const results = {};
  for (const ex of dictionary.extractors || []) {
    try {
      const re = new RegExp(ex.regex, 'g');
      if (ex.parseAs === 'json') {
        const m = html.match(new RegExp(ex.regex));
        if (m && m[1]) {
          try { results[ex.name] = JSON.parse(m[1]); }
          catch { results[ex.name] = { parseError: true, raw: m[1].slice(0, 500) }; }
        }
      } else if (ex.parseAs === 'json-summary') {
        const m = html.match(new RegExp(ex.regex));
        if (m && m[1]) {
          try {
            const data = JSON.parse(m[1]);
            const summary = { topLevelKeys: Object.keys(data) };
            for (const k of ex.summaryKeys || []) if (data[k] !== undefined) summary[k] = data[k];
            results[ex.name] = summary;
          } catch { /* skip */ }
        }
      } else if (ex.parseAs === 'json-array') {
        const matches = [...html.matchAll(re)];
        const collected = [];
        for (const m of matches) {
          try {
            const data = JSON.parse(m[1]);
            const nodes = Array.isArray(data) ? data : [data];
            for (const n of nodes) {
              const t = n['@type'];
              const allowed = !ex.filterByAtType || (Array.isArray(t) ? t.some((x) => ex.filterByAtType.includes(x)) : ex.filterByAtType.includes(t));
              if (!allowed) continue;
              if (ex.keepFields) {
                const projected = {};
                for (const f of ex.keepFields) if (n[f] !== undefined) projected[f] = n[f];
                collected.push(projected);
              } else {
                collected.push(n);
              }
            }
          } catch { /* skip malformed */ }
        }
        if (collected.length) results[ex.name] = collected;
      }
    } catch { /* swallow */ }
  }
  return results;
}

// Catch-all: every script src + inline-script preview. Always runs, dictionary-independent.
export function collectRawScripts(html) {
  const $ = loadCheerio(html);
  const externalScripts = [];
  const inlineScriptPreviews = [];
  $('script').each((_, el) => {
    const src = $(el).attr('src');
    if (src) {
      externalScripts.push(src);
    } else {
      const content = $(el).html() || '';
      const trimmed = content.trim();
      if (trimmed.length > 0) {
        inlineScriptPreviews.push({
          length: trimmed.length,
          preview: trimmed.slice(0, 200).replace(/\s+/g, ' '),
        });
      }
    }
  });
  return { externalScripts, inlineScriptPreviews };
}

// Drill into GTM containers to find pixels hidden inside. Optional.
export async function fetchGtmContainer(containerId, fetchFn) {
  const url = `https://www.googletagmanager.com/gtm.js?id=${encodeURIComponent(containerId)}`;
  try {
    const { body } = await fetchFn(url);
    const findings = {};
    // Facebook Pixel IDs
    const fbIds = [...new Set([...body.matchAll(/['"](\d{13,16})['"]/g)].map((m) => m[1]))];
    if (fbIds.length) findings.candidateNumericIds = fbIds.slice(0, 10);
    // GA4 measurement IDs
    const gaIds = [...new Set([...body.matchAll(/G-[A-Z0-9]{8,12}/g)].map((m) => m[0]))];
    if (gaIds.length) findings.ga4MeasurementIds = gaIds;
    // Universal Analytics IDs
    const uaIds = [...new Set([...body.matchAll(/UA-\d{4,10}-\d+/g)].map((m) => m[0]))];
    if (uaIds.length) findings.universalAnalyticsIds = uaIds;
    // AW conversion IDs
    const awIds = [...new Set([...body.matchAll(/AW-\d{9,12}/g)].map((m) => m[0]))];
    if (awIds.length) findings.googleAdsIds = awIds;
    // FB Pixel from explicit fbq init
    const fbq = [...new Set([...body.matchAll(/fbq\(\s*['"]init['"]\s*,\s*['"](\d{10,20})['"]/g)].map((m) => m[1]))];
    if (fbq.length) findings.facebookPixelIds = fbq;
    return { containerId, ...findings, containerSizeBytes: body.length };
  } catch (err) {
    return { containerId, error: err.message };
  }
}

