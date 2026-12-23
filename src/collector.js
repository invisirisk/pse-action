// Installs and starts pse-data-collector (S-1).
//
// The action installs a pinned, checksum-verified collector: the version and the
// SHA-256 digest for each OS/arch are fixed in collector-pin.json, so a release of
// this action always runs exactly the collector build it was reviewed with.
// Update the pin with scripts/update-collector-pin.sh.

const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const COLLECTOR_PIN = require('./collector-pin.json');

const PIN_PLATFORMS = ['linux-amd64', 'linux-arm64', 'darwin-amd64', 'darwin-arm64'];
const PIN_FILE = 'src/collector-pin.json';
const PIN_UPDATE_SCRIPT = 'scripts/update-collector-pin.sh';
const VERSION_PATTERN = /^[0-9]+\.[0-9]+\.[0-9]+([-+][0-9A-Za-z.-]+)?$/;
const SHA256_PATTERN = /^[0-9a-f]{64}$/;
const DEFAULT_ENV_FILE = '/tmp/ir_envs';
const DEFAULT_INSTALL_DIR = '/usr/local/bin';
const BINARY_NAME = 'pse-data-collector';

function timestamp(date = new Date()) {
  return date.toTimeString().slice(0, 8);
}

function log(message) {
  console.log(`[pse][${timestamp()}] ${message}`);
}

function validatePin(pin = COLLECTOR_PIN) {
  const problems = [];
  const version = pin && typeof pin.version === 'string' ? pin.version : '';
  if (!VERSION_PATTERN.test(version)) {
    problems.push(`version is "${version || '(missing)'}"`);
  }
  const digests = (pin && pin.sha256) || {};
  for (const platform of PIN_PLATFORMS) {
    if (!SHA256_PATTERN.test(String(digests[platform] || ''))) {
      problems.push(`sha256["${platform}"] is not a lowercase hex SHA-256 digest`);
    }
  }
  if (problems.length > 0) {
    throw new Error(
      `The pse-data-collector pin in ${PIN_FILE} is not set (${problems.join('; ')}). `
      + `Maintainers: run ${PIN_UPDATE_SCRIPT} <version> before releasing this action.`,
    );
  }
  return { version, sha256: digests };
}

function detectPlatform(platform = process.platform, arch = process.arch) {
  let normalizedArch;
  if (arch === 'x64') {
    normalizedArch = 'amd64';
  } else if (arch === 'arm64') {
    normalizedArch = 'arm64';
  } else {
    throw new Error(`Unsupported architecture: ${arch}`);
  }
  return { os: platform, arch: normalizedArch };
}

function bootstrapMode(mode) {
  // For backwards compatibility, `docker-intercept` (and an unset mode) runs native.
  return !mode || mode === 'docker-intercept' ? 'native' : mode;
}

function failureReason(status, body = '') {
  if (status === 401) {
    return 'Unauthorized request';
  }
  if (status === 0) {
    return 'Unable to reach InvisiRisk';
  }
  const match = String(body).replace(/\n/g, '').match(/^[\s\S]*"(detail|message|error)"\s*:\s*"([^"]*)"/);
  if (match && match[2]) {
    return match[2];
  }
  if (status === 403) {
    return 'Access denied';
  }
  if (status === 404) {
    return 'Service not found';
  }
  if (status >= 400 && status < 500) {
    return 'Request rejected';
  }
  return 'Service temporarily unavailable';
}

function envFilePath(env) {
  return env.IR_ENV_FILE || DEFAULT_ENV_FILE;
}

function passThrough(reason, env, writeErr = (line) => process.stderr.write(`${line}\n`)) {
  const rule = '======================================================================';
  for (const line of [
    rule,
    'WARNING: BAF PASS-THROUGH MODE ACTIVATED',
    rule,
    `Reason: ${reason}`,
    'Security inspection: DISABLED',
    'Policy enforcement: DISABLED',
    'Build execution: CONTINUES WITHOUT PROTECTION',
    rule,
  ]) {
    writeErr(line);
  }
  if (env.GITHUB_ACTIONS === 'true') {
    writeErr(`::warning title=BAF pass-through mode activated::${reason.replace(/%/g, '%25')}`);
  }
  fs.appendFileSync(envFilePath(env), 'export PSE_PROXY_IP=""\n');
}

function setupError(title, message) {
  console.log(`::error title=${title}::${message}`);
  return new Error('PSE bootstrap failed. See the annotated error above for details.');
}

async function readBodyText(response) {
  try {
    return await response.text();
  } catch {
    return '';
  }
}

function collectorEnv(env, mode, runner) {
  const result = { ...env };
  delete result.BOOTSTRAP_URL;
  if ('MODE' in result) {
    result.MODE = mode;
  }
  if ('RUNNER' in result) {
    result.RUNNER = runner;
  }
  result.IR_CLASSIFICATION_MODE = env.IR_CLASSIFICATION_MODE || 'native';
  result.PSE_JOB_IDENTIFIER = env.PSE_JOB_IDENTIFIER || '';
  result.PSE_JOB_LABEL = env.PSE_JOB_LABEL || '';
  return result;
}

/**
 * Installs the pinned pse-data-collector and runs `pse-data-collector run`.
 *
 * The download API request is the action's first call to InvisiRisk during
 * setup, so its failures map to the outcomes setup had before S-1:
 * - 401, 403 and transport errors (InvisiRisk unreachable): setup fails, with
 *   the same error annotations as before for 401 and 403.
 * - any other non-2xx status (for example 404 or 5xx): pass-through. The build
 *   continues unprotected (banner, warning and `export PSE_PROXY_IP=""` in the
 *   persisted env file).
 * Other hard failures: an unset pin, an unsupported architecture, a malformed
 * API response, a failed binary download, a SHA-256 mismatch or a failed install.
 */
async function runBootstrap(env, {
  execFile = execFileSync,
  fetchImpl = fetch,
  pin = COLLECTOR_PIN,
  platform = process.platform,
  arch = process.arch,
  getuid = () => (typeof process.getuid === 'function' ? process.getuid() : -1),
  tmpdir = os.tmpdir(),
  writeErr,
} = {}) {
  const pinned = validatePin(pin);
  const mode = bootstrapMode(env.MODE);
  const runner = env.RUNNER || 'github';
  const target = detectPlatform(platform, arch);
  log(`Detected OS=${target.os} arch=${target.arch}`);

  const query = new URLSearchParams({ arch: target.arch, os: target.os, version: pinned.version });
  const downloadApiUrl = `${env.IR_URL}/ingestionapi/v1/pse-data-collector/download?${query}`;

  log('Fetching download URL...');
  let response;
  try {
    response = await fetchImpl(downloadApiUrl, {
      headers: { 'x-api-key': env.IR_TOKEN },
      redirect: 'manual',
    });
  } catch (error) {
    throw setupError(
      'PSE bootstrap unreachable',
      `Unable to reach InvisiRisk at ${env.IR_URL}: ${error.message}`,
    );
  }
  const responseText = await readBodyText(response);
  if (response.status === 401) {
    throw setupError(
      'PSE bootstrap unauthorized',
      `Unauthorized request from InvisiRisk bootstrap API. Verify the authentication token is valid for ${env.IR_URL}.`,
    );
  }
  if (response.status === 403) {
    throw setupError(
      'PSE bootstrap forbidden',
      `Forbidden request from InvisiRisk bootstrap API. Verify the authentication token is authorized for ${env.IR_URL} and has access to the target project.`,
    );
  }
  if (response.status < 200 || response.status >= 300) {
    passThrough(failureReason(response.status, responseText), env, writeErr);
    return { passThrough: true };
  }

  let downloadUrl = '';
  try {
    const payload = JSON.parse(responseText);
    downloadUrl = payload && typeof payload.download_url === 'string' ? payload.download_url : '';
  } catch {
    downloadUrl = '';
  }
  if (!downloadUrl) {
    throw new Error(`Failed to get download URL. Response: ${responseText}`);
  }

  const platformKey = `${target.os}-${target.arch}`;
  const expected = pinned.sha256[platformKey];
  if (!expected) {
    throw new Error(`No pinned SHA-256 for pse-data-collector on ${platformKey}.`);
  }

  log(`Downloading ${BINARY_NAME} ${pinned.version}...`);
  let binaryResponse;
  try {
    binaryResponse = await fetchImpl(downloadUrl, { redirect: 'manual' });
  } catch (error) {
    throw new Error(`Failed to download ${BINARY_NAME}: ${error.message}`);
  }
  if (!binaryResponse.ok) {
    throw new Error(`Failed to download ${BINARY_NAME} (HTTP status ${binaryResponse.status}).`);
  }
  const binary = Buffer.from(await binaryResponse.arrayBuffer());
  const actual = createHash('sha256').update(binary).digest('hex');
  if (actual !== expected) {
    throw new Error(
      `${BINARY_NAME} ${pinned.version} for ${platformKey} failed SHA-256 verification: `
      + `expected ${expected}, got ${actual}. Nothing was installed.`,
    );
  }
  log(`Verified SHA-256 ${actual}`);

  const installDir = env.INSTALL_DIR || DEFAULT_INSTALL_DIR;
  const installedPath = path.join(installDir, BINARY_NAME);
  const tempDir = fs.mkdtempSync(path.join(tmpdir, `${BINARY_NAME}-`));
  try {
    const tempBinary = path.join(tempDir, BINARY_NAME);
    fs.writeFileSync(tempBinary, binary, { mode: 0o755 });
    fs.chmodSync(tempBinary, 0o755);

    log(`Installing to ${installedPath}...`);
    const [command, args] = getuid() === 0
      ? ['mv', [tempBinary, installedPath]]
      : ['sudo', ['mv', tempBinary, installedPath]];
    try {
      execFile(command, args, { stdio: 'inherit' });
    } catch (error) {
      throw new Error(`Failed to install ${BINARY_NAME} to ${installDir}: ${error.message}`);
    }
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
  log(`${BINARY_NAME} installed successfully`);

  log(`Running ${BINARY_NAME} in mode=${mode} runner=${runner}`);
  try {
    execFile(
      installedPath,
      ['run', '--mode', mode, '--runner', runner, '--ir-url', env.IR_URL, '--app-token', env.IR_TOKEN],
      { stdio: 'inherit', env: collectorEnv(env, mode, runner) },
    );
  } catch (error) {
    // As before, the outcome of setup follows the persisted env file below.
    console.error(`[pse][ERROR] ${BINARY_NAME} run exited with status ${error.status ?? 'unknown'}`);
  }

  const envFile = envFilePath(env);
  if (!fs.existsSync(envFile)) {
    throw new Error(`Expected persisted env file at ${envFile}, but it was not created`);
  }
  return { passThrough: false };
}

module.exports = {
  COLLECTOR_PIN,
  PIN_PLATFORMS,
  bootstrapMode,
  collectorEnv,
  detectPlatform,
  failureReason,
  passThrough,
  runBootstrap,
  validatePin,
};
