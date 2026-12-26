#!/usr/bin/env node
'use strict';

const fs = require('fs');

const LEVEL_MAP = {
  error: 'HIGH',
  warning: 'MEDIUM',
  note: 'LOW',
};

// SARIF levels stop at "error", so only the score can tell critical from high. Not every tool sends one.
function severityOf(run, result) {
  const rule = run.tool?.driver?.rules?.find((r) => r.id === result.ruleId);
  const score = Number(rule?.properties?.['security-severity']);
  if (score >= 9) return 'CRITICAL';
  if (score >= 7) return 'HIGH';
  if (score >= 4) return 'MEDIUM';
  if (score > 0) return 'LOW';
  return LEVEL_MAP[result.level || rule?.defaultConfiguration?.level || 'warning'] || 'LOW';
}

// The API accepts 60 requests a minute, so a long report has to wait its turn.
async function send(url, options) {
  const res = await fetch(url, options);
  if (res.status !== 429) return res;
  const seconds = Number(res.headers.get('retry-after')) || 60;
  console.log(`rate limited, waiting ${seconds}s`);
  await new Promise((resolve) => setTimeout(resolve, seconds * 1000));
  return send(url, options);
}

const keyOf = ({ tool, title, file }) => [tool, title, file].join('|');

// Counts instead of a set, because one rule can match the same file more than once.
async function countUnresolved(base, headers) {
  const counts = new Map();
  const limit = 500;
  for (let offset = 0; ; offset += limit) {
    const res = await send(`${base}/findings?limit=${limit}&offset=${offset}`, { headers });
    if (!res.ok) throw new Error(`could not list findings: ${res.status}`);
    const page = await res.json();
    for (const f of page.filter(({ status }) => status !== 'resolved')) {
      counts.set(keyOf(f), (counts.get(keyOf(f)) || 0) + 1);
    }
    if (page.length < limit) return counts;
  }
}

async function ingest(sarifFile, base) {
  let sarif;
  try {
    sarif = JSON.parse(fs.readFileSync(sarifFile, 'utf8'));
  } catch (e) {
    console.error('could not read sarif file:', e.message);
    process.exit(1);
  }

  const headers = { 'Content-Type': 'application/json' };
  if (process.env.API_KEY) headers['x-api-key'] = process.env.API_KEY;

  const unresolved = await countUnresolved(base, headers);
  let ok = 0;
  let known = 0;
  let skipped = 0;

  for (const run of sarif.runs || []) {
    const tool = (run.tool?.driver?.name || 'unknown').toLowerCase();
    for (const result of run.results || []) {
      const severity = severityOf(run, result);
      const message = (result.message?.text || '').split('\n')[0];
      const title = [result.ruleId, message].filter(Boolean).join(': ').slice(0, 200) || 'unknown';
      const file =
        result.locations?.[0]?.physicalLocation?.artifactLocation?.uri || '';

      const key = keyOf({ tool, title, file });
      if (unresolved.get(key)) {
        unresolved.set(key, unresolved.get(key) - 1);
        known++;
        continue;
      }

      try {
        const res = await send(`${base}/findings`, {
          method: 'POST',
          headers,
          body: JSON.stringify({ tool, severity, title, file }),
        });
        if (res.ok) {
          ok++;
        } else {
          const body = await res.json().catch(() => ({}));
          console.error(`skip: ${body.error || res.status} -- ${title.slice(0, 60)}`);
          skipped++;
        }
      } catch (e) {
        console.error(`request failed: ${e.message}`);
        skipped++;
      }
    }
  }

  console.log(`done: ${ok} imported, ${known} already open, ${skipped} skipped`);
}

if (require.main === module) {
  const [,, sarifFile, base = 'http://localhost:3000'] = process.argv;
  if (!sarifFile) {
    console.error('usage: node scripts/ingest-sarif.js <file.sarif> [api-url]');
    process.exit(1);
  }
  ingest(sarifFile, base).catch((e) => {
    console.error('import failed:', e.message);
    process.exit(1);
  });
}

module.exports = { ingest, severityOf };
