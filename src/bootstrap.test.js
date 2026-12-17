const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { runBootstrap } = require('./index');

for (const scenario of [
  { status: '200', transport: 0, script: 0, expected: 0 },
  { status: '200', transport: 0, script: 42, expected: 42 },
  { status: '200', transport: 0, script: 0, expected: 44, collectorMissing: true },
  { status: '401', transport: 0, expected: 44, reason: 'Unauthorized request', body: '{"message":"Unauthorized"}' },
  { status: '403', transport: 0, expected: 44, reason: 'Access denied' },
  { status: '403', transport: 0, expected: 44, reason: 'Upgrade your plan.', body: '{"detail":"Upgrade your plan."}' },
  { status: '404', transport: 0, expected: 44, reason: 'Service not found' },
  { status: '422', transport: 0, expected: 44, reason: 'Request rejected' },
  { status: '500', transport: 0, expected: 44, reason: 'Service temporarily unavailable' },
  { status: '503', transport: 0, expected: 44, reason: '100% unavailable', body: '{"message":"100% unavailable"}' },
  { status: '000', transport: 7, expected: 44, reason: 'Unable to reach InvisiRisk' },
]) {
  test(`bootstrap fetches once: HTTP ${scenario.status}, transport ${scenario.transport}, script ${scenario.script}, reason ${scenario.reason}, collector ${scenario.collectorMissing ? 'missing' : 'present'}`, () => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-bootstrap-'));
    try {
      const count = path.join(directory, 'requests');
      const marker = path.join(directory, 'executed');
      fs.writeFileSync(path.join(directory, 'curl'), `#!/bin/bash
printf x >> "$REQUEST_COUNT"
while [[ $# -gt 0 ]]; do
  if [[ "$1" == -o ]]; then output="$2"; shift; fi
  shift
done
printf '%s' "$RESPONSE_BODY" > "$output"
printf '%s' "$RESPONSE_STATUS"
exit "$CURL_EXIT"
`, { mode: 0o755 });
      if (!scenario.collectorMissing) {
        fs.writeFileSync(path.join(directory, 'pse-data-collector'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
      }
      let script;
      runBootstrap({ IR_URL: 'https://example.invalid', IR_TOKEN: 'fixture' }, (_file, args) => {
        script = args[1];
      });
      const result = spawnSync('bash', ['-c', script], {
        encoding: 'utf8',
        env: {
          ...process.env,
          PATH: `${directory}:${process.env.PATH}`,
          TMPDIR: directory,
          IR_URL: 'https://example.invalid',
          IR_TOKEN: 'fixture',
          BOOTSTRAP_URL: 'https://example.invalid/bootstrap',
          REQUEST_COUNT: count,
          SCRIPT_MARKER: marker,
          RESPONSE_BODY: scenario.body || `touch "$SCRIPT_MARKER"; exit ${scenario.script || 0}`,
          RESPONSE_STATUS: scenario.status,
          CURL_EXIT: String(scenario.transport),
        },
      });
      assert.equal(result.status, scenario.expected, result.stderr);
      assert.equal(fs.readFileSync(count, 'utf8'), 'x');
      assert.equal(fs.existsSync(marker), scenario.status === '200');
      assert.equal(fs.readdirSync(directory).some((name) => name.startsWith('tmp.')), false);
      if (scenario.reason) {
        assert.ok(result.stdout.includes('WARNING: BAF PASS-THROUGH MODE ACTIVATED'), result.stdout);
        assert.ok(result.stdout.includes(`Reason: ${scenario.reason}\n`), result.stdout);
        assert.ok(result.stdout.includes('Build execution: CONTINUES WITHOUT PROTECTION'), result.stdout);
        const annotation = scenario.reason.replace(/%/g, '%25');
        assert.ok(result.stdout.includes(`::warning title=BAF pass-through mode activated::${annotation}\n`), result.stdout);
        assert.doesNotMatch(result.stdout, /::error/);
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
}

test('runBootstrap reports pass-through without throwing and other failures as errors', () => {
  const env = { IR_URL: 'https://example.invalid', IR_TOKEN: 'fixture' };
  const failWith = (status) => () => {
    const error = new Error('bash failed');
    error.status = status;
    throw error;
  };

  assert.equal(runBootstrap({ ...env }, () => {}), true);
  assert.equal(runBootstrap({ ...env }, failWith(44)), false);
  assert.throws(() => runBootstrap({ ...env }, failWith(1)), /PSE bootstrap failed/);
});
