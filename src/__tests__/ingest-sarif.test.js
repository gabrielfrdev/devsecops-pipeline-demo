const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const app = require('../index');
const { ingest, severityOf } = require('../../scripts/ingest-sarif');

const runWith = (rule) => ({ tool: { driver: { name: 'Trivy', rules: [{ id: 'r1', ...rule }] } } });
const scored = (score) => runWith({ properties: { 'security-severity': score } });

describe('severityOf', () => {
  it.each([
    ['9.0', 'CRITICAL'],
    ['8.9', 'HIGH'],
    ['7.0', 'HIGH'],
    ['6.9', 'MEDIUM'],
    ['4.0', 'MEDIUM'],
    ['3.9', 'LOW'],
    ['0.0', 'HIGH'],
  ])('score %s on an error is %s', (score, expected) => {
    expect(severityOf(scored(score), { ruleId: 'r1', level: 'error' })).toBe(expected);
  });

  it.each([
    ['error', 'HIGH'],
    ['warning', 'MEDIUM'],
    ['note', 'LOW'],
    [undefined, 'MEDIUM'],
  ])('level %s without a score is %s', (level, expected) => {
    expect(severityOf({}, { level })).toBe(expected);
  });

  it('falls back to the level of the rule', () => {
    const run = runWith({ defaultConfiguration: { level: 'error' } });
    expect(severityOf(run, { ruleId: 'r1' })).toBe('HIGH');
    expect(severityOf(run, { ruleId: 'r1', level: 'note' })).toBe('LOW');
  });
});

describe('ingest', () => {
  const file = path.join(os.tmpdir(), `ingest-${process.pid}.sarif`);
  let server;

  beforeAll((done) => {
    server = app.listen(0, done);
  });

  afterAll((done) => {
    fs.rmSync(file, { force: true });
    server.close(done);
  });

  const result = { ruleId: 'r1', level: 'error', message: { text: 'Package: zlib\nVersion: 1.0' } };

  async function importResults(results) {
    fs.writeFileSync(file, JSON.stringify({ runs: [{ ...scored('9.8'), results }] }));
    const base = `http://localhost:${server.address().port}`;
    await ingest(file, base);
    return (await fetch(`${base}/findings`)).json();
  }

  beforeEach(() => {
    jest.spyOn(console, 'log').mockImplementation(() => {});
  });

  it('stores the rule id and the severity', async () => {
    const [stored] = await importResults([result]);
    expect(stored).toMatchObject({ tool: 'trivy', title: 'r1: Package: zlib', severity: 'CRITICAL' });
  });

  it('skips what is already open', async () => {
    expect(await importResults([result])).toHaveLength(1);
  });

  it('keeps repeated matches of the same rule', async () => {
    expect(await importResults([result, result])).toHaveLength(2);
    expect(await importResults([result, result])).toHaveLength(2);
  });

  it('adds a resolved finding again when it comes back', async () => {
    const [first] = await importResults([result]);
    await request(app).patch(`/findings/${first.id}`).send({ status: 'resolved' });
    expect(await importResults([result, result])).toHaveLength(3);
  });

  it('stops when the api refuses the key', async () => {
    const base = `http://localhost:${server.address().port}`;
    const refused = jest.spyOn(global, 'fetch').mockResolvedValue({ ok: false, status: 401 });
    await expect(ingest(file, base)).rejects.toThrow('could not list findings: 401');
    refused.mockRestore();
  });
});
