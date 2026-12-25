const fs = require('fs');
const os = require('os');
const path = require('path');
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

  it('stores the severity in the api', async () => {
    const run = { ...scored('9.8'), results: [{ ruleId: 'r1', level: 'error', message: { text: 'first' } }] };
    fs.writeFileSync(file, JSON.stringify({ runs: [run] }));
    jest.spyOn(console, 'log').mockImplementation(() => {});
    const base = `http://localhost:${server.address().port}`;

    await ingest(file, base);

    const [stored] = await (await fetch(`${base}/findings`)).json();
    expect(stored).toMatchObject({ tool: 'trivy', title: 'first', severity: 'CRITICAL' });
  });
});
