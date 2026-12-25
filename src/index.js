const { createHash, timingSafeEqual } = require('crypto');
const express = require('express');
const helmet = require('helmet');
const { rateLimit } = require('express-rate-limit');
const promClient = require('prom-client');
const { version } = require('../package.json');

const register = new promClient.Registry();
if (process.env.NODE_ENV !== 'test') {
  promClient.collectDefaultMetrics({ register });
}

const findingsGauge = new promClient.Gauge({
  name: 'findings_total',
  help: 'current findings by severity and status',
  labelNames: ['severity', 'status'],
  registers: [register],
});

const app = express();
const PORT = process.env.PORT || 3000;

app.use(helmet());

// Before the rate limit, so a busy client cannot make Kubernetes think the pod is down.
app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});


const limiter = rateLimit({ windowMs: 60 * 1000, max: 60 });
app.use(limiter);

// Hashing gives both sides the same length, which timingSafeEqual requires.
function sameKey(received, expected) {
  const digest = (value) => createHash('sha256').update(String(value)).digest();
  return timingSafeEqual(digest(received), digest(expected));
}

app.use((req, res, next) => {
  if (!process.env.API_KEY) return next();
  if (req.path === '/version' || req.path === '/metrics') return next();
  if (!sameKey(req.headers['x-api-key'], process.env.API_KEY)) {
    return res.status(401).json({ error: 'unauthorized' });
  }
  next();
});

app.use(express.json());

const VALID_SEVERITIES = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const VALID_STATUSES = ['open', 'mitigating', 'resolved'];

const findings = new Map();
let nextId = 1;

function syncFindingsGauge() {
  findingsGauge.reset();
  for (const f of findings.values()) {
    findingsGauge.inc({ severity: f.severity, status: f.status });
  }
}

// Mean time to remediate, in hours. Null until something is resolved, because 0 would look like an instant fix.
function meanHoursToResolve(all) {
  const resolved = all.filter((f) => f.closedAt);
  if (resolved.length === 0) return null;
  const totalMs = resolved.reduce((sum, f) => sum + (new Date(f.closedAt) - new Date(f.createdAt)), 0);
  return Number((totalMs / resolved.length / 3600000).toFixed(2));
}

app.get('/version', (req, res) => {
  res.json({ version });
});

app.get('/metrics', async (req, res) => {
  res.set('Content-Type', register.contentType);
  res.send(await register.metrics());
});

app.get('/findings/summary', (req, res) => {
  const all = Array.from(findings.values());
  const bySeverity = {};
  const byStatus = {};
  for (const f of all) {
    bySeverity[f.severity] = (bySeverity[f.severity] || 0) + 1;
    byStatus[f.status] = (byStatus[f.status] || 0) + 1;
  }
  res.json({ total: all.length, bySeverity, byStatus, mttrHours: meanHoursToResolve(all) });
});

app.get('/findings', (req, res) => {
  let results = Array.from(findings.values());
  if (req.query.severity) results = results.filter((f) => f.severity === String(req.query.severity).toUpperCase());
  if (req.query.status) results = results.filter((f) => f.status === req.query.status);
  if (req.query.tool) results = results.filter((f) => f.tool === req.query.tool);
  const total = results.length;
  const limit = Math.min(Math.max(parseInt(req.query.limit, 10) || 100, 1), 500);
  const offset = Math.max(parseInt(req.query.offset, 10) || 0, 0);
  res.set('X-Total-Count', String(total));
  res.json(results.slice(offset, offset + limit));
});

app.get('/findings/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const finding = findings.get(id);
  if (!finding) return res.status(404).json({ error: 'finding not found' });
  res.json(finding);
});

app.post('/findings', (req, res) => {
  const { tool, severity, title, description, file } = req.body || {};
  if (!tool || !severity || !title) {
    return res.status(400).json({ error: 'tool, severity, and title are required' });
  }
  if ([tool, title, description, file].some((value) => value != null && typeof value !== 'string')) {
    return res.status(400).json({ error: 'tool, title, description, and file must be text' });
  }
  if (!VALID_SEVERITIES.includes(String(severity).toUpperCase())) {
    return res.status(400).json({ error: `severity must be one of: ${VALID_SEVERITIES.join(', ')}` });
  }
  const now = new Date().toISOString();
  const finding = {
    id: nextId++,
    tool,
    severity: String(severity).toUpperCase(),
    title,
    description: description || '',
    file: file || '',
    status: 'open',
    createdAt: now,
    updatedAt: now,
  };
  findings.set(finding.id, finding);
  syncFindingsGauge();
  res.status(201).json(finding);
});

app.patch('/findings/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  const finding = findings.get(id);
  if (!finding) return res.status(404).json({ error: 'finding not found' });
  const { status } = req.body || {};
  if (!VALID_STATUSES.includes(status)) {
    return res.status(400).json({ error: `status must be one of: ${VALID_STATUSES.join(', ')}` });
  }
  const now = new Date().toISOString();
  const updated = { ...finding, status, updatedAt: now };
  if (status === 'resolved' && finding.status !== 'resolved') updated.closedAt = now;
  if (status !== 'resolved') delete updated.closedAt;
  findings.set(id, updated);
  syncFindingsGauge();
  res.json(updated);
});

app.delete('/findings/:id', (req, res) => {
  const id = parseInt(req.params.id, 10);
  if (!findings.has(id)) return res.status(404).json({ error: 'finding not found' });
  findings.delete(id);
  syncFindingsGauge();
  res.status(204).send();
});

// Without this, Express answers a malformed body with an HTML page that includes the stack trace.
app.use((err, req, res, next) => {
  if (res.headersSent) return next(err);
  const status = err.status || 500;
  if (status >= 500) console.error(err);
  res.status(status).json({ error: status < 500 ? 'invalid request' : 'internal error' });
});

if (require.main === module) {
  app.listen(PORT, () => {
    console.log('listening on :' + PORT);
  });
}

module.exports = app;
