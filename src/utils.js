const fs = require('fs');
const os = require('os');

const DEPRECATED_CLEANUP_MESSAGE = 'The "cleanup" input is deprecated. Cleanup runs automatically through the action post step. Remove the cleanup step from your workflow.';
const DEPRECATED_SEND_JOB_STATUS_MESSAGE = 'The "send_job_status" input is deprecated. GitHub Actions workflow status collection is now handled internally by the action. Remove the InvisiRisk\'s Gather Analytics job from your workflow.';

function readNamedValue(prefix, name) {
  const key = `${prefix}_${name.replace(/ /g, '_').replace(/-/g, '_').toUpperCase()}`;
  return (process.env[key] || '').trim();
}

function getInput(name) {
  return readNamedValue('INPUT', name);
}

function getState(name) {
  return (process.env[`STATE_${name}`] || '').trim();
}

function pick(...values) {
  for (const value of values) {
    const normalized = typeof value === 'string' ? value.trim() : '';
    if (normalized) {
      return normalized;
    }
  }
  return '';
}

function saveState(name, value) {
  const stateFile = process.env.GITHUB_STATE;
  if (stateFile) {
    fs.appendFileSync(stateFile, `${name}=${value}${os.EOL}`, 'utf8');
  }
}

function exportVariable(name, value) {
  // GITHUB_ENV is line-based: a line break would start a new entry.
  if (/[\r\n]/.test(String(name)) || /[\r\n]/.test(String(value))) {
    throw new Error(`Refusing to export ${JSON.stringify(String(name).split(/[\r\n]/)[0])}: the name or value contains a line break.`);
  }
  process.env[name] = value;
  const envFile = process.env.GITHUB_ENV;
  if (envFile) {
    fs.appendFileSync(envFile, `${name}=${value}${os.EOL}`, 'utf8');
  }
}

function maskSecret(value) {
  if (value) {
    console.log(`::add-mask::${value}`);
  }
}

function buildEnv(overrides = {}) {
  return {
    ...process.env,
    RUNNER: 'github',
    ...overrides,
  };
}

function warn(message, title = 'PSE Action') {
  console.warn(`::warning title=${title}::${message}`);
}

function handleDeprecatedCleanupInput(isPost = false) {
  const shouldWarn = isPost ? getState('skip_post') === 'cleanup' : getInput('cleanup') === 'true';
  if (!shouldWarn) {
    return false;
  }

  warn(DEPRECATED_CLEANUP_MESSAGE, 'Deprecated cleanup input');
  if (!isPost) {
    saveState('skip_post', 'cleanup');
  }
  return true;
}

function handleDeprecatedSendJobStatusInput(isPost = false) {
  const shouldWarn = isPost ? getState('skip_post') === 'send_job_status' : getInput('send_job_status') === 'true';
  if (!shouldWarn) {
    return false;
  }

  warn(DEPRECATED_SEND_JOB_STATUS_MESSAGE, 'Deprecated send_job_status input');
  if (!isPost) {
    saveState('skip_post', 'send_job_status');
  }
  return true;
}

function handleDeprecatedInputs(isPost = false) {
  return handleDeprecatedCleanupInput(isPost) || handleDeprecatedSendJobStatusInput(isPost);
}

module.exports = {
  buildEnv,
  exportVariable,
  getState,
  getInput,
  handleDeprecatedCleanupInput,
  handleDeprecatedInputs,
  handleDeprecatedSendJobStatusInput,
  maskSecret,
  pick,
  saveState,
};
