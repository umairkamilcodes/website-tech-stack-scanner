# website-tech-stack-scanner

Generic, dictionary-driven tech-stack detection. Native HTML fetch + cheerio + optional Playwright for SPA sites. No third-party detection-as-a-service.

Designed to be **handed to clients and reused across use cases** — all domain knowledge lives in JSON dictionaries, not the engine code.

## Install

```bash
cd website-tech-stack-scanner
npm install
# postinstall installs Chromium for Playwright (~300MB, one-time)
```

## Usage

```bash
# Single URL with default dictionary
node crawl-tech-stack.js https://example.com

# Multiple URLs from a fixtures file
node crawl-tech-stack.js --fixtures examples/fixtures.json

# Custom dictionary
node crawl-tech-stack.js --dictionary my-dictionary.json https://example.com

# With GTM container deep-scan (finds pixels hidden inside GTM)
node crawl-tech-stack.js --gtm https://example.com

# Force Playwright for SPA-heavy sites with a content-load selector
node crawl-tech-stack.js --headless --wait-selector "[id^='blvd-book-now']" https://pink-aesthetics.com/

# Skip Playwright entirely (for fast batch scans)
node crawl-tech-stack.js --no-headless --fixtures examples/fixtures.json
```

## File layout

```
crawl-tech-stack.js       CLI + analyze flow
engine.js                 Generic engine: fingerprints, extractors, raw-scripts, GTM, hooks
dictionaries/
  default.json            One dictionary per use case
examples/
  fixtures.json           URL lists for batch runs
output/                   Per-URL result JSON
```

## Dictionary format

Each dictionary has 3 sections:

```json
{
  "name": "your-use-case",
  "description": "...",
  "fingerprints": [...],
  "extractors": [...]
}
```

### `fingerprints[]`

Each rule:
```json
{
  "category": "bookingPlatform",
  "name": "Boulevard",
  "patterns": ["blvd::currentBusiness", "js\\.joinblvd\\.com"],
  "extractRegex": "callrail\\.com/companies/(\\d+)",
  "extractField": "companyId",
  "extractPrefix": "GTM-",
  "configFlagIfMissingExtract": "configured"
}
```

- `patterns` — array of regex strings. Rule matches if ANY pattern matches the HTML.
- `extractRegex` (optional) — pull a config value (pixel ID, container ID, etc.) from the HTML.
- `extractField` — key under `config` to store the extracted value.
- `extractPrefix` (optional) — prepended to the captured group.
- `configFlagIfMissingExtract` (optional) — if pattern matched but extract didn't, set `config[flag] = false`. Used to distinguish "script loaded" from "script loaded AND configured."

### `extractors[]`

Pull embedded JSON metadata blocks from inline scripts:

```json
{
  "name": "boulevard_currentBusiness",
  "regex": "blvd::currentBusiness\\s*=\\s*(\\{[\\s\\S]*?\\});",
  "parseAs": "json"
}
```

`parseAs` options:
- `json` — single object
- `json-summary` — parse object, return only top-level keys + listed `summaryKeys`
- `json-array` — parse all matches, optionally filter by `@type`, project to `keepFields`

## Output shape

```json
{
  "url": "https://pink-aesthetics.com/",
  "fetchedAt": "2026-05-28T...",
  "renderedBy": "playwright-escalated",
  "httpStatus": 200,
  "elapsedMs": 8400,
  "htmlLength": 184221,
  "dictionary": "default",
  "verticalSaas": { "primaryBooking": "Boulevard", "primaryPayment": "Stripe" },
  "techStackByCategory": {
    "bookingPlatform": [{ "name": "Boulevard" }],
    "callTracking": [{ "name": "CallRail", "config": { "companyId": "12345" } }],
    "marketingPixel": [{ "name": "Facebook Pixel", "config": { "configured": false, "pixelId": null } }]
  },
  "embeddedJsonMetadata": {
    "boulevard_currentBusiness": { "id": "...", "facebook_pixel_id": null, ... },
    "jsonld": [{ "@type": "BeautySalon", "name": "...", "telephone": "..." }]
  },
  "gtmContainerScans": [
    { "containerId": "GTM-K49KL4T", "facebookPixelIds": [...], "ga4MeasurementIds": [...] }
  ],
  "rawScripts": {
    "externalCount": 42,
    "external": ["https://...", ...],
    "inlineCount": 18,
    "inlinePreviews": [{ "length": 1284, "preview": "..." }]
  }
}
```

## What's always captured (regardless of dictionary)

- `rawScripts.external` — every `<script src="...">` URL on the page
- `rawScripts.inlinePreviews` — first 200 chars of every inline script (first 20 only)
- `htmlLength`, `renderedBy`, `httpStatus`, `elapsedMs` — diagnostic metadata

This means even if your dictionary has no rule for a script, you'll see it in `rawScripts.external` and can decide whether to add a rule.

## Authoring a new dictionary

1. Copy `dictionaries/default.json` to `dictionaries/my-use-case.json`.
2. Run the engine against a few of your target URLs **without rules** — read the `rawScripts.external` output.
3. Pick the script URLs that matter for your use case, write `patterns` rules.
4. For scripts that have an ID worth extracting (pixel ID, container ID), add `extractRegex`.

## SPA handling

- **Fast path**: plain `undici` fetch (~0.5–3s)
- **Auto-escalation**: if HTML is < 5KB or contains an empty SPA shell (`<div id="root">`, etc.), Playwright runs automatically
- **Playwright wait strategy**: `domcontentloaded` → optional `waitForSelector` → content-size-stable loop (waits up to 6 × 800ms for the page size to stabilize). This handles deferred-bootstrap SPAs like Boulevard widgets where `networkidle` returns too early.

## GTM deep-scan

Some operators load Facebook Pixel / GA4 from inside a GTM container, which means the script URL never appears in the page HTML. Pass `--gtm` and the engine fetches `https://www.googletagmanager.com/gtm.js?id=<container>` for every detected GTM container, then scans the response for pixel IDs.

## Tradeoffs vs. third-party detection

| Concern | This tool | Clay | Wappalyzer-style actors | Firecrawl scrape |
|---------|-----------|------|-------------------------|------------------|
| Cost per domain | $0 | ~1 credit | $0.01–$0.10 | $0.005 |
| Latency | 0.5–3s (8–15s w/ Playwright) | 30–90s | 20–40s | 3–8s |
| `configured?` flag (e.g. Pixel ID populated) | ✓ | ✗ | ✗ | manual |
| Embedded JSON extraction | ✓ | ✗ | ✗ | ✓ |
| Catch-all raw-scripts surface | ✓ | ✗ | partial | ✓ |
| GTM container deep-scan | ✓ (opt-in) | ✗ | ✗ | manual |
| Customizable taxonomy | ✓ (dictionary) | ✗ | ✗ | ✗ |
| Cloudflare-protected sites | partial | ✓ | ✓ | ✓ stealth |
| Maintenance burden | you own the rules | none | none | none |

## When to use third-party tools instead

- **Cloudflare-protected sites that this tool can't fetch** — fall back to Firecrawl with stealth proxy.
- **Compliance / TLS / DNS metadata** — Apify `cerridwen/techstack-detector` returns that surface.
- **Wide-net discovery of unknown sites** — Clay's broad detection captures things you didn't think to write rules for.

Once you know which signals matter for your use case, native detection is faster, cheaper, and more precise.
