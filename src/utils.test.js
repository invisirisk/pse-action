const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { exportVariable } = require('./utils');

function withGithubEnv(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-utils-test-'));
  const envFile = path.join(dir, 'github_env');
  const original = process.env.GITHUB_ENV;
  process.env.GITHUB_ENV = envFile;
  t.after(() => {
    if (original === undefined) {
      delete process.env.GITHUB_ENV;
    } else {
      process.env.GITHUB_ENV = original;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return envFile;
}

test('exportVariable writes a single-line value to GITHUB_ENV and process.env', (t) => {
  const envFile = withGithubEnv(t);
  t.after(() => delete process.env.PSE_UTILS_TEST);

  exportVariable('PSE_UTILS_TEST', 'value=with=equals');

  assert.equal(fs.readFileSync(envFile, 'utf8'), `PSE_UTILS_TEST=value=with=equals${os.EOL}`);
  assert.equal(process.env.PSE_UTILS_TEST, 'value=with=equals');
});

for (const [label, name, value] of [
  ['LF in the value', 'PSE_UTILS_TEST', 'token\nEXTRA=1'],
  ['CR in the value', 'PSE_UTILS_TEST', 'token\rEXTRA=1'],
  ['CRLF in the value', 'PSE_UTILS_TEST', 'token\r\n'],
  ['LF in the name', 'PSE_UTILS_TEST\nEXTRA', 'token'],
]) {
  test(`exportVariable rejects a ${label} and writes nothing`, (t) => {
    const envFile = withGithubEnv(t);

    assert.throws(() => exportVariable(name, value), /the name or value contains a line break/);
    assert.equal(fs.existsSync(envFile), false);
    assert.equal(process.env.PSE_UTILS_TEST, undefined);
  });
}

test('exportVariable does not include the rejected value in its error', (t) => {
  withGithubEnv(t);
  assert.throws(
    () => exportVariable('IR_TOKEN', 'secret-part\nsecond-part'),
    (error) => !error.message.includes('secret-part') && !error.message.includes('second-part'),
  );
});
