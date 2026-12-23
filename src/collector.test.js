const test = require('node:test');
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  COLLECTOR_PIN,
  failureReason,
  runBootstrap,
  validatePin,
} = require('./collector');

const BINARY = Buffer.from('#!/bin/sh\necho pinned collector\n');
const BINARY_SHA256 = createHash('sha256').update(BINARY).digest('hex');
const OTHER_SHA256 = 'f'.repeat(64);
const PIN = {
  version: '1.4.2',
  sha256: {
    'linux-amd64': BINARY_SHA256,
    'linux-arm64': OTHER_SHA256,
    'darwin-amd64': OTHER_SHA256,
    'darwin-arm64': OTHER_SHA256,
  },
};
const DOWNLOAD_URL = 'https://downloads.example/pse-data-collector-linux-amd64-1.4.2?sig=abc';
const BANNER_RULE = '======================================================================';

function jsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => text,
  };
}

function binaryResponse(status, buffer) {
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => buffer.buffer.slice(buffer.byteOffset, buffer.byteOffset + buffer.byteLength),
  };
}

function setup(t, { fetchResponses, execFile, env = {}, uid = 1000, pin = PIN } = {}) {
  t.mock.method(console, 'log', () => {});
  t.mock.method(console, 'error', () => {});
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pse-collector-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const tmpdir = path.join(dir, 'tmp');
  fs.mkdirSync(tmpdir);
  const fetchCalls = [];
  const execCalls = [];
  const stderr = [];
  const runtimeEnv = {
    IR_URL: 'https://ir.example',
    IR_TOKEN: 'runtime-token',
    RUNNER: 'github',
    MODE: 'native',
    GITHUB_ACTIONS: 'true',
    IR_ENV_FILE: path.join(dir, 'ir_envs'),
    INSTALL_DIR: path.join(dir, 'bin'),
    ...env,
  };
  const responses = [...(fetchResponses || [])];
  const options = {
    pin,
    platform: 'linux',
    arch: 'x64',
    getuid: () => uid,
    tmpdir,
    writeErr: (line) => stderr.push(line),
    fetchImpl: async (url, init) => {
      fetchCalls.push({ url, init });
      const next = responses.shift();
      if (next instanceof Error) {
        throw next;
      }
      return next;
    },
    execFile: (command, args, opts) => {
      execCalls.push({ command, args, opts });
      if (execFile) {
        execFile(command, args, opts, runtimeEnv);
      }
    },
  };
  return { dir, tmpdir, fetchCalls, execCalls, stderr, env: runtimeEnv, options };
}

function writesEnvFile(command, args, opts, env) {
  if (args[0] === 'run') {
    fs.writeFileSync(env.IR_ENV_FILE, 'export PSE_PROXY_IP="10.0.0.1"\n');
  }
}

test('the committed collector pin is either a complete pin or the UNSET placeholder', () => {
  if (COLLECTOR_PIN.version === 'UNSET') {
    assert.throws(() => validatePin(COLLECTOR_PIN), /pin in src\/collector-pin\.json is not set/);
  } else {
    assert.doesNotThrow(() => validatePin(COLLECTOR_PIN));
  }
});

test('runBootstrap fails before any request when the pin is unset', async (t) => {
  const ctx = setup(t, { pin: { version: 'UNSET', sha256: {} } });
  await assert.rejects(
    runBootstrap(ctx.env, ctx.options),
    /pse-data-collector pin in src\/collector-pin\.json is not set \(version is "UNSET".*Maintainers: run scripts\/update-collector-pin\.sh <version>/,
  );
  assert.equal(ctx.fetchCalls.length, 0);
  assert.equal(ctx.execCalls.length, 0);
});

test('validatePin rejects a pin with a missing or malformed platform digest', () => {
  assert.throws(
    () => validatePin({ ...PIN, sha256: { ...PIN.sha256, 'darwin-arm64': 'ABC' } }),
    /sha256\["darwin-arm64"\] is not a lowercase hex SHA-256 digest/,
  );
  assert.throws(() => validatePin({ version: '1.4', sha256: PIN.sha256 }), /version is "1\.4"/);
  assert.deepEqual(validatePin(PIN), PIN);
});

for (const { name, response, reason } of [
  { name: '404 with detail', response: jsonResponse(404, { detail: 'Collector 100% missing' }), reason: 'Collector 100% missing' },
  { name: '422', response: jsonResponse(422, ''), reason: 'Request rejected' },
  { name: '404', response: jsonResponse(404, 'not json'), reason: 'Service not found' },
  { name: '500', response: jsonResponse(500, { error: 'Failed to generate download link' }), reason: 'Failed to generate download link' },
  { name: '503', response: jsonResponse(503, ''), reason: 'Service temporarily unavailable' },
]) {
  test(`runBootstrap passes through on download API ${name}`, async (t) => {
    const ctx = setup(t, { fetchResponses: [response] });

    const result = await runBootstrap(ctx.env, ctx.options);

    assert.deepEqual(result, { passThrough: true });
    assert.deepEqual(ctx.stderr, [
      BANNER_RULE,
      'WARNING: BAF PASS-THROUGH MODE ACTIVATED',
      BANNER_RULE,
      `Reason: ${reason}`,
      'Security inspection: DISABLED',
      'Policy enforcement: DISABLED',
      'Build execution: CONTINUES WITHOUT PROTECTION',
      BANNER_RULE,
      `::warning title=BAF pass-through mode activated::${reason.replace(/%/g, '%25')}`,
    ]);
    assert.equal(fs.readFileSync(ctx.env.IR_ENV_FILE, 'utf8'), 'export PSE_PROXY_IP=""\n');
    assert.equal(ctx.fetchCalls.length, 1);
    assert.equal(ctx.execCalls.length, 0);
  });
}

for (const { name, response, annotation } of [
  {
    name: '401',
    response: jsonResponse(401, { message: 'Unauthorized' }),
    annotation: '::error title=PSE bootstrap unauthorized::Unauthorized request from InvisiRisk bootstrap API. Verify the authentication token is valid for https://ir.example.',
  },
  {
    name: '403',
    response: jsonResponse(403, { detail: 'Project inactive' }),
    annotation: '::error title=PSE bootstrap forbidden::Forbidden request from InvisiRisk bootstrap API. Verify the authentication token is authorized for https://ir.example and has access to the target project.',
  },
  {
    name: 'network error',
    response: new Error('getaddrinfo ENOTFOUND ir.example'),
    annotation: '::error title=PSE bootstrap unreachable::Unable to reach InvisiRisk at https://ir.example: getaddrinfo ENOTFOUND ir.example',
  },
]) {
  test(`runBootstrap fails setup on download API ${name}`, async (t) => {
    const ctx = setup(t, { fetchResponses: [response] });

    await assert.rejects(
      runBootstrap(ctx.env, ctx.options),
      /PSE bootstrap failed\. See the annotated error above for details\./,
    );

    assert.deepEqual(console.log.mock.calls.map((call) => call.arguments[0]).filter((line) => line.startsWith('::')), [annotation]);
    assert.deepEqual(ctx.stderr, []);
    assert.equal(fs.existsSync(ctx.env.IR_ENV_FILE), false);
    assert.equal(ctx.fetchCalls.length, 1);
    assert.equal(ctx.execCalls.length, 0);
  });
}

test('runBootstrap pass-through appends to an existing env file', async (t) => {
  const ctx = setup(t, { fetchResponses: [jsonResponse(502, '')] });
  fs.writeFileSync(ctx.env.IR_ENV_FILE, 'export EXISTING="1"\n');

  await runBootstrap(ctx.env, ctx.options);

  assert.equal(fs.readFileSync(ctx.env.IR_ENV_FILE, 'utf8'), 'export EXISTING="1"\nexport PSE_PROXY_IP=""\n');
});

test('runBootstrap requests the pinned version with the runtime token', async (t) => {
  const ctx = setup(t, { fetchResponses: [jsonResponse(404, '')] });

  await runBootstrap(ctx.env, ctx.options);

  const url = new URL(ctx.fetchCalls[0].url);
  assert.equal(`${url.origin}${url.pathname}`, 'https://ir.example/ingestionapi/v1/pse-data-collector/download');
  assert.equal(url.searchParams.get('arch'), 'amd64');
  assert.equal(url.searchParams.get('os'), 'linux');
  assert.equal(url.searchParams.get('version'), '1.4.2');
  assert.equal(ctx.fetchCalls[0].init.headers['x-api-key'], 'runtime-token');
  assert.equal(ctx.fetchCalls[0].init.redirect, 'manual');
});

test('runBootstrap fails on a digest mismatch without installing or running anything', async (t) => {
  const tampered = Buffer.from('different bytes');
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, tampered)],
  });
  const actual = createHash('sha256').update(tampered).digest('hex');

  await assert.rejects(
    runBootstrap(ctx.env, ctx.options),
    new RegExp(`pse-data-collector 1\\.4\\.2 for linux-amd64 failed SHA-256 verification: expected ${BINARY_SHA256}, got ${actual}\\. Nothing was installed\\.`),
  );
  assert.equal(ctx.fetchCalls[1].url, DOWNLOAD_URL);
  assert.equal(ctx.execCalls.length, 0);
  assert.equal(fs.existsSync(ctx.env.INSTALL_DIR), false);
  assert.deepEqual(fs.readdirSync(ctx.tmpdir), []);
  assert.equal(fs.existsSync(ctx.env.IR_ENV_FILE), false);
});

test('runBootstrap fails when the binary download fails', async (t) => {
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(403, Buffer.alloc(0))],
  });

  await assert.rejects(runBootstrap(ctx.env, ctx.options), /Failed to download pse-data-collector \(HTTP status 403\)/);
  assert.equal(ctx.execCalls.length, 0);
});

test('runBootstrap fails when the download API response has no download_url', async (t) => {
  const ctx = setup(t, { fetchResponses: [jsonResponse(200, { os: 'linux' })] });

  await assert.rejects(runBootstrap(ctx.env, ctx.options), /Failed to get download URL\. Response: \{"os":"linux"\}/);
  assert.equal(ctx.execCalls.length, 0);
});

test('runBootstrap fails on an unsupported architecture', async (t) => {
  const ctx = setup(t);

  await assert.rejects(runBootstrap(ctx.env, { ...ctx.options, arch: 'ia32' }), /Unsupported architecture: ia32/);
  assert.equal(ctx.fetchCalls.length, 0);
});

test('runBootstrap installs the verified binary with sudo and runs the collector', async (t) => {
  let installedBytes;
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, BINARY)],
    env: {
      MODE: 'docker-intercept',
      PSE_JOB_IDENTIFIER: 'build matrix-1234abcd',
      PSE_JOB_LABEL: 'build ubuntu-2204',
      PSE_IMAGE_TAG: 'latest',
    },
    execFile: (command, args, opts, env) => {
      if (command === 'sudo') {
        installedBytes = fs.readFileSync(args[1]);
        assert.equal(fs.statSync(args[1]).mode & 0o777, 0o755);
      }
      writesEnvFile(command, args, opts, env);
    },
  });

  const result = await runBootstrap(ctx.env, ctx.options);

  assert.deepEqual(result, { passThrough: false });
  const installedPath = path.join(ctx.env.INSTALL_DIR, 'pse-data-collector');
  assert.equal(ctx.execCalls.length, 2);
  assert.equal(ctx.execCalls[0].command, 'sudo');
  assert.equal(ctx.execCalls[0].args[0], 'mv');
  assert.equal(ctx.execCalls[0].args[2], installedPath);
  assert.deepEqual(installedBytes, BINARY);

  const runCall = ctx.execCalls[1];
  assert.equal(runCall.command, installedPath);
  assert.deepEqual(runCall.args, [
    'run', '--mode', 'native', '--runner', 'github', '--ir-url', 'https://ir.example', '--app-token', 'runtime-token',
  ]);
  assert.equal(runCall.opts.stdio, 'inherit');
  assert.equal(runCall.opts.env.MODE, 'native');
  assert.equal(runCall.opts.env.RUNNER, 'github');
  assert.equal(runCall.opts.env.IR_CLASSIFICATION_MODE, 'native');
  assert.equal(runCall.opts.env.PSE_JOB_IDENTIFIER, 'build matrix-1234abcd');
  assert.equal(runCall.opts.env.PSE_JOB_LABEL, 'build ubuntu-2204');
  assert.equal(runCall.opts.env.PSE_IMAGE_TAG, 'latest');
  assert.equal(runCall.opts.env.IR_TOKEN, 'runtime-token');
  assert.equal(runCall.opts.env.IR_ENV_FILE, ctx.env.IR_ENV_FILE);
  assert.deepEqual(fs.readdirSync(ctx.tmpdir), []);
  assert.deepEqual(ctx.stderr, []);
});

test('runBootstrap installs without sudo as root and forwards sidecar mode and classification', async (t) => {
  const ctx = setup(t, {
    uid: 0,
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, BINARY)],
    env: { MODE: 'sidecar', IR_CLASSIFICATION_MODE: 'off' },
    execFile: writesEnvFile,
  });

  await runBootstrap(ctx.env, ctx.options);

  assert.equal(ctx.execCalls[0].command, 'mv');
  assert.deepEqual(ctx.execCalls[1].args.slice(0, 3), ['run', '--mode', 'sidecar']);
  assert.equal(ctx.execCalls[1].opts.env.IR_CLASSIFICATION_MODE, 'off');
  assert.equal(ctx.execCalls[1].opts.env.PSE_JOB_IDENTIFIER, '');
  assert.equal(ctx.execCalls[1].opts.env.PSE_JOB_LABEL, '');
});

test('runBootstrap fails when the collector does not create the persisted env file', async (t) => {
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, BINARY)],
    execFile: (command, args) => {
      if (args[0] === 'run') {
        throw Object.assign(new Error('exit 1'), { status: 1 });
      }
    },
  });

  await assert.rejects(
    runBootstrap(ctx.env, ctx.options),
    new RegExp(`Expected persisted env file at ${ctx.env.IR_ENV_FILE.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&')}, but it was not created`),
  );
});

test('runBootstrap keeps the persisted env file as the setup outcome when the collector exits non-zero', async (t) => {
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, BINARY)],
    execFile: (command, args, opts, env) => {
      writesEnvFile(command, args, opts, env);
      if (args[0] === 'run') {
        throw Object.assign(new Error('exit 2'), { status: 2 });
      }
    },
  });

  assert.deepEqual(await runBootstrap(ctx.env, ctx.options), { passThrough: false });
});

test('runBootstrap fails when installing the binary fails', async (t) => {
  const ctx = setup(t, {
    fetchResponses: [jsonResponse(200, { download_url: DOWNLOAD_URL }), binaryResponse(200, BINARY)],
    execFile: (command) => {
      if (command === 'sudo') {
        throw new Error('sudo: a password is required');
      }
    },
  });

  await assert.rejects(runBootstrap(ctx.env, ctx.options), /Failed to install pse-data-collector .*sudo: a password is required/);
  assert.equal(ctx.execCalls.length, 1);
  assert.deepEqual(fs.readdirSync(ctx.tmpdir), []);
});

test('failureReason prefers the last detail, message or error field in the body', () => {
  assert.equal(failureReason(422, '{"message":"first",\n"detail":"second"}'), 'second');
  assert.equal(failureReason(429, ''), 'Request rejected');
  assert.equal(failureReason(302, ''), 'Service temporarily unavailable');
  assert.equal(failureReason(401, '{"detail":"ignored"}'), 'Unauthorized request');
});
