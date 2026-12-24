const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { runBootstrap } = require('./index');

for (const scenario of [
  { status: '200', transport: 0, script: 0, expected: 0 },
  { status: '200', transport: 0, script: 42, expected: 42 },
  { status: '200', transport: 0, script: 0, expected: 44, collectorMissing: true },
  { status: '401', transport: 0, expected: 1, title: 'PSE bootstrap unauthorized', error: 'Unauthorized request from InvisiRisk bootstrap API. Verify the authentication token is valid for https://example.invalid.', body: '{"message":"Unauthorized"}' },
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
      if (scenario.error) {
        assert.ok(result.stdout.includes(`::error title=${scenario.title}::${scenario.error}\n`), result.stdout);
        assert.doesNotMatch(result.stdout, /PASS-THROUGH/);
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

test('runBootstrap keeps the pass-through exit code when the login shell runs a failing bash_logout', () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-login-shell-'));
  try {
    const home = path.join(directory, 'home');
    fs.mkdirSync(home);
    fs.writeFileSync(path.join(home, '.bash_logout'), 'false\n');
    fs.writeFileSync(path.join(directory, 'curl'), `#!/bin/bash
while [[ $# -gt 0 ]]; do
  if [[ "$1" == -o ]]; then output="$2"; shift; fi
  shift
done
printf '%s' "$RESPONSE_BODY" > "$output"
printf '%s' "$RESPONSE_STATUS"
`, { mode: 0o755 });
    fs.writeFileSync(path.join(directory, 'pse-data-collector'), '#!/bin/bash\nexit 0\n', { mode: 0o755 });
    const environment = (status, body) => ({
      PATH: `${directory}:/usr/bin:/bin`,
      HOME: home,
      SHLVL: '0',
      IR_URL: 'https://example.invalid',
      IR_TOKEN: 'fixture',
      RESPONSE_STATUS: status,
      RESPONSE_BODY: body,
    });
    const quiet = (file, args, options) => execFileSync(file, args, { ...options, stdio: 'ignore' });

    assert.throws(() => runBootstrap(environment('401', '{"message":"Unauthorized"}'), quiet), /PSE bootstrap failed/);
    assert.equal(runBootstrap(environment('403', '{"detail":"Upgrade your plan."}'), quiet), false);
    assert.equal(runBootstrap(environment('200', 'exit 0'), quiet), true);
    assert.throws(() => runBootstrap(environment('200', 'exit 42'), quiet), /PSE bootstrap failed/);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
});
