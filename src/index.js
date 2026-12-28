const { execFileSync } = require('child_process');
const { createHash } = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { getRequestErrorMessage, OIDC_MESSAGES } = require('./messages');
const { buildEnv, exportVariable, getInput, handleDeprecatedInputs, maskSecret, pick, saveState } = require('./utils');

const DEFAULT_OIDC_AUDIENCE = 'invisirisk-oidc-validator';

const CLASSIFICATION_MODES = ['native', 'off'];

const PASS_THROUGH_EXIT_CODE = 44;

function info(message) {
  console.log(`[BAF] ${message}`);
}

function debug(enabled, message) {
  if (enabled) {
    console.log(`::debug::${message}`);
  }
}

class OidcError extends Error {
  constructor(title, message) {
    super(message);
    this.name = 'OidcError';
    this.title = title;
  }
}

function oidcError(title, message) {
  return new OidcError(title, message);
}

function oidcMessageError({ title, message }) {
  return oidcError(title, message);
}

function escapeWorkflowCommand(value) {
  return String(value)
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

function reportFailure(error, log = console.error) {
  if (error instanceof OidcError) {
    log(`::error title=${escapeWorkflowCommand(error.title)}::${escapeWorkflowCommand(error.message)}`);
    return;
  }
  log(`PSE setup failed: ${error.message}`);
}

function buildOidcExchangeUrl(apiUrl, debugEnabled = false) {
  try {
    return new URL('/oidc/exchange', apiUrl).toString();
  } catch (error) {
    debug(debugEnabled, `Failed to build the OIDC exchange URL: ${error.message}`);
    throw oidcMessageError(OIDC_MESSAGES.configurationRequired);
  }
}

async function parseJsonResponse(response, errorMessage, debugEnabled = false) {
  try {
    return await response.json();
  } catch (error) {
    debug(debugEnabled, `Failed to parse JSON response: ${error.message}`);
    throw oidcMessageError(errorMessage);
  }
}

function withHttpStatus(message, status) {
  return `${message} (HTTP status ${status})`;
}

function handleRequestError(origin, status) {
  const { title, message } = getRequestErrorMessage(origin, status);
  return oidcError(title, withHttpStatus(message, status));
}

async function requestGithubOidcToken(
  audience,
  envSource = process.env,
  fetchImpl = fetch,
  debugEnabled = false,
) {
  const requestUrl = envSource.ACTIONS_ID_TOKEN_REQUEST_URL;
  const requestToken = envSource.ACTIONS_ID_TOKEN_REQUEST_TOKEN;
  if (!requestUrl || !requestToken) {
    throw oidcMessageError(OIDC_MESSAGES.github.accessRequired);
  }
  if (!fetchImpl) {
    throw oidcMessageError(OIDC_MESSAGES.github.runnerUnavailable);
  }

  const separator = requestUrl.includes('?') ? '&' : '?';
  const url = `${requestUrl}${separator}audience=${encodeURIComponent(audience)}`;
  debug(debugEnabled, `Requesting GitHub OIDC token with audience "${audience}".`);

  let response;
  try {
    response = await fetchImpl(url, {
      headers: {
        Authorization: `Bearer ${requestToken}`,
        Accept: 'application/json',
      },
    });
  } catch (error) {
    debug(debugEnabled, `GitHub OIDC token request failed: ${error.message}`);
    throw oidcMessageError(OIDC_MESSAGES.github.connectionUnavailable);
  }

  if (!response.ok) {
    throw oidcMessageError(OIDC_MESSAGES.github.accessDenied);
  }

  const payload = await parseJsonResponse(
    response,
    OIDC_MESSAGES.github.invalidResponse,
    debugEnabled,
  );
  if (!payload || typeof payload.value !== 'string' || !payload.value) {
    throw oidcMessageError(OIDC_MESSAGES.github.tokenMissing);
  }
  debug(debugEnabled, 'Received GitHub OIDC token.');
  return payload.value;
}

/**
 * Fetches the current GitHub Actions run from the GitHub API and extracts the
 * source branch and numeric workflow ID. These values identify the workflow to
 * BAF and are included in the subsequent OIDC token exchange request.
 *
 * @returns {Promise<{branch: string, workflowId: number}>} The validated
 * workflow context required by the OIDC exchange.
 */
async function requestGithubWorkflowContext({
  githubToken,
  envSource = process.env,
  fetchImpl = fetch,
  debugEnabled = false,
}) {
  if (!githubToken) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.accessRequired);
  }
  if (!envSource.GITHUB_REPOSITORY || !envSource.GITHUB_RUN_ID) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.contextMissing);
  }
  if (!fetchImpl) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.runnerUnavailable);
  }

  const [owner, repository] = envSource.GITHUB_REPOSITORY.split('/');
  if (!owner || !repository) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.contextMissing);
  }

  const apiUrl = pick(envSource.GITHUB_API_URL, 'https://api.github.com').replace(/\/$/, '');
  const workflowRunUrl = `${apiUrl}/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repository)}/actions/runs/${encodeURIComponent(envSource.GITHUB_RUN_ID)}`;
  debug(debugEnabled, `Requesting GitHub workflow context for run ${envSource.GITHUB_RUN_ID}.`);

  let response;
  try {
    response = await fetchImpl(workflowRunUrl, {
      headers: {
        Authorization: `Bearer ${githubToken}`,
        Accept: 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
      },
    });
  } catch (error) {
    debug(debugEnabled, `GitHub workflow context request failed: ${error.message}`);
    throw oidcMessageError(OIDC_MESSAGES.workflow.connectionUnavailable);
  }
  debug(debugEnabled, `GitHub workflow context response status: ${response.status}.`);

  if (!response.ok) {
    throw handleRequestError('github', response.status);
  }

  const payload = await parseJsonResponse(
    response,
    OIDC_MESSAGES.workflow.invalidResponse,
    debugEnabled,
  );
  const workflowId = Number(payload && payload.workflow_id);
  if (!Number.isInteger(workflowId) || workflowId <= 0) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.idMissing);
  }

  const branch = payload && typeof payload.head_branch === 'string'
    ? payload.head_branch.trim()
    : '';
  if (!branch) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.branchRequired);
  }

  debug(debugEnabled, `Resolved GitHub branch "${branch}" and workflow_id ${workflowId}.`);
  return { branch, workflowId };
}

function extractTokenFromExchangeResponse(payload, debugEnabled = false) {
  const normalizedPayload = unwrapLambdaProxyPayload(payload, debugEnabled);
  return normalizedPayload && typeof normalizedPayload.api_key === 'string'
    ? normalizedPayload.api_key.trim()
    : '';
}

function unwrapLambdaProxyPayload(payload, debugEnabled = false) {
  if (!payload || typeof payload !== 'object' || typeof payload.body !== 'string') {
    return payload;
  }

  try {
    return JSON.parse(payload.body);
  } catch (error) {
    debug(debugEnabled, `Failed to parse OIDC Lambda proxy response: ${error.message}`);
    throw oidcMessageError(OIDC_MESSAGES.exchange.invalidResponse);
  }
}

function getExchangePayloadStatusCode(payload) {
  const statusCode = payload && Number(payload.statusCode);
  return Number.isInteger(statusCode) ? statusCode : null;
}

async function exchangeOidcForToken({
  exchangeUrl,
  audience,
  branch,
  workflowId,
  envSource,
  fetchImpl = fetch,
  debugEnabled = false,
}) {
  if (!exchangeUrl) {
    throw oidcMessageError(OIDC_MESSAGES.configurationRequired);
  }
  if (!branch) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.branchRequired);
  }
  if (!Number.isInteger(Number(workflowId)) || Number(workflowId) <= 0) {
    throw oidcMessageError(OIDC_MESSAGES.workflow.idMissing);
  }

  const oidcToken = await requestGithubOidcToken(audience, envSource, fetchImpl, debugEnabled);
  debug(debugEnabled, `Exchanging GitHub OIDC token at ${exchangeUrl}.`);

  let response;
  try {
    response = await fetchImpl(exchangeUrl, {
      method: 'POST',
      headers: {
        Accept: 'application/json',
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        oidc_token: oidcToken,
        branch,
        workflow_id: Number(workflowId),
      }),
    });
  } catch (error) {
    debug(debugEnabled, `OIDC token exchange request failed: ${error.message}`);
    throw oidcMessageError(OIDC_MESSAGES.exchange.connectionUnavailable);
  }
  debug(debugEnabled, `OIDC exchange response status: ${response.status}.`);

  if (!response.ok) {
    throw handleRequestError('oidc', response.status);
  }

  const payload = await parseJsonResponse(
    response,
    OIDC_MESSAGES.exchange.invalidResponse,
    debugEnabled,
  );
  const payloadStatusCode = getExchangePayloadStatusCode(payload);
  if (payloadStatusCode !== null && (payloadStatusCode < 200 || payloadStatusCode >= 300)) {
    throw handleRequestError('oidc', payloadStatusCode);
  }
  const token = extractTokenFromExchangeResponse(payload, debugEnabled);
  if (!token) {
    throw oidcMessageError(OIDC_MESSAGES.exchange.tokenMissing);
  }
  debug(debugEnabled, 'OIDC exchange returned a runtime token.');
  return token;
}

function isUnevaluatedExpression(value) {
  return typeof value === 'string' && value.includes('${{');
}

function matrixIdentity(value) {
  const input = pick(value);
  if (!input || input === 'null' || input === '{}' || isUnevaluatedExpression(input)) {
    return { scanKey: '', scanLabel: '' };
  }

  let matrix;
  try {
    matrix = JSON.parse(input);
  } catch {
    return { scanKey: '', scanLabel: '' };
  }
  if (!matrix || typeof matrix !== 'object' || Array.isArray(matrix)) {
    return { scanKey: '', scanLabel: '' };
  }

  const hash = createHash('sha256').update(JSON.stringify(matrix)).digest('hex').slice(0, 8);
  const scanKey = 'matrix-' + hash;
  const preferred = matrix.label ?? matrix.name;
  const scanLabel = preferred !== undefined && preferred !== null && String(preferred).trim()
    ? String(preferred).replace(/\s+/g, ' ').trim()
    : scanKey;
  return { scanKey, scanLabel };
}

function runBootstrap(env, execFile = execFileSync) {
  const bootstrapUrl = new URL('/ingestionapi/v1/pse/bootstrap', env.IR_URL);
  const bootstrapParams = new URLSearchParams({
    //? for backwards compatibility, if MODE is `docker-intercept`, we want to use native mode for the bootstrap script
    mode: !env.MODE || env.MODE === "docker-intercept" ? "native" : env.MODE,
    runner: env.RUNNER || 'github',
  });
  if (env.IR_CLASSIFICATION_MODE) {
    bootstrapParams.set('classification', env.IR_CLASSIFICATION_MODE);
  }
  if (env.PSE_JOB_IDENTIFIER) {
    bootstrapParams.set('job_identifier', env.PSE_JOB_IDENTIFIER);
  }
  if (env.PSE_JOB_LABEL) {
    bootstrapParams.set('job_label', env.PSE_JOB_LABEL);
  }
  bootstrapUrl.search = bootstrapParams.toString();

  env.BOOTSTRAP_URL = bootstrapUrl.toString();

  const bootstrapCommand = `
set -euo pipefail
bootstrap_file=$(mktemp)
trap 'rm -f "$bootstrap_file"' EXIT
pass_through_banner() {
  local rule="======================================================================"
  local annotation=$1
  printf '%s\\n' "$rule" "WARNING: BAF PASS-THROUGH MODE ACTIVATED" "$rule" "Reason: $1" "Security inspection: DISABLED" "Policy enforcement: DISABLED" "Build execution: CONTINUES WITHOUT PROTECTION" "$rule"
  annotation=\${annotation//'%'/'%25'}
  echo "::warning title=BAF pass-through mode activated::$annotation"
}
if ! http_status=$(curl -sS -o "$bootstrap_file" -w "%{http_code}" -H "x-api-key: $IR_TOKEN" "$BOOTSTRAP_URL"); then
  reason="Unable to reach InvisiRisk"
elif [[ "$http_status" == 2?? ]]; then
  bash "$bootstrap_file" || { status=$?; set +e; exit "$status"; }
  set +e
  command -v pse-data-collector >/dev/null 2>&1 || exit ${PASS_THROUGH_EXIT_CODE}
  exit 0
elif [ "$http_status" = "401" ]; then
  echo "::error title=PSE bootstrap unauthorized::Unauthorized request from InvisiRisk bootstrap API. Verify the authentication token is valid for $IR_URL."
  exit 1
else
  reason=$(tr -d '\\n' < "$bootstrap_file" | sed -nE 's/.*"(detail|message|error)"[[:space:]]*:[[:space:]]*"([^"]*)".*/\\2/p')
  if [ -z "$reason" ]; then
    case "$http_status" in
      403) reason="Access denied" ;;
      404) reason="Service not found" ;;
      4??) reason="Request rejected" ;;
      *) reason="Service temporarily unavailable" ;;
    esac
  fi
fi
pass_through_banner "$reason"
set +e
exit ${PASS_THROUGH_EXIT_CODE}
`;

  try {
    execFile('bash', ['-lc', bootstrapCommand], {
      stdio: 'inherit',
      env,
    });
  } catch (error) {
    if (error && error.status === PASS_THROUGH_EXIT_CODE) {
      return false;
    }
    throw new Error('PSE bootstrap failed. See the annotated error above for details.');
  }
  return true;
}

function exportPassThroughEnv(tmpdir = os.tmpdir()) {
  exportVariable('PSE_PROXY_IP', '');
  const placeholder = path.join(tmpdir, 'pse-pass-through-ca.pem');
  try {
    fs.writeFileSync(placeholder, '');
  } catch {
    return;
  }
  exportVariable('PSE_CA_CERT_PATH', placeholder);
}

function buildRuntimeEnv(inputReader = getInput, envSource = process.env) {
  const env = buildEnv({
    IR_URL: inputReader('api_url'),
    IR_TOKEN: pick(inputReader('app_token'), envSource.IR_TOKEN, envSource.APP_TOKEN),
  });

  const mode = pick(inputReader('mode'));
  if (mode) {
    env.MODE = mode;
  }

  if ((mode || 'native') === 'sidecar') {
    env.PSE_IMAGE_TAG = pick(inputReader('pse_image_tag'), 'latest');
  }

  const classification = pick(inputReader('classification'), envSource.IR_CLASSIFICATION_MODE);
  if (classification) {
    const normalized = classification.toLowerCase();
    if (!CLASSIFICATION_MODES.includes(normalized)) {
      throw new Error(`Invalid classification "${classification}". Use one of: ${CLASSIFICATION_MODES.join(', ')}.`);
    }
    env.IR_CLASSIFICATION_MODE = normalized;
  }

  const debug = pick(inputReader('debug'));
  if (debug === 'true') {
    env.DEBUG = 'true';
  }

  const collectDependencies = pick(inputReader('collect_dependencies'));
  if (collectDependencies) {
    env.COLLECT_DEPENDENCIES = collectDependencies;
  }

  const workdir = pick(inputReader('workdir'));
  if (workdir) {
    env.WORKDIR = workdir;
  }

  const githubToken = pick(inputReader('github_token'), envSource.GITHUB_TOKEN);
  if (githubToken) {
    env.GITHUB_TOKEN = githubToken;
  }

  const baseJobLabel = pick(envSource.GITHUB_JOB);
  const matrix = matrixIdentity(inputReader('matrix_obj'));
  const derivedJobLabel = [baseJobLabel, matrix.scanLabel].filter(Boolean).join(' ');
  const inputJobLabel = pick(inputReader('job_label'));
  const jobLabel = inputJobLabel && !isUnevaluatedExpression(inputJobLabel)
    ? inputJobLabel
    : derivedJobLabel;

  const baseJobIdentifier = baseJobLabel;
  const derivedJobIdentifier = [baseJobIdentifier, matrix.scanKey].filter(Boolean).join(' ');
  const inputJobIdentifier = pick(inputReader('job_identifier'));
  const jobIdentifier = inputJobIdentifier && !isUnevaluatedExpression(inputJobIdentifier)
    ? inputJobIdentifier
    : derivedJobIdentifier;

  if (jobLabel) {
    env.PSE_JOB_LABEL = jobLabel;
  }
  if (jobIdentifier) {
    env.PSE_JOB_IDENTIFIER = jobIdentifier;
  }

  return env;
}

async function run({
  execFile = execFileSync,
  inputReader = getInput,
  envSource = process.env,
  fetchImpl = fetch,
} = {}) {
  const env = buildRuntimeEnv(inputReader, envSource);

  if (!env.IR_URL) {
    throw new Error('Missing required input: api_url');
  }
  const debugEnabled = pick(inputReader('debug'), env.DEBUG, envSource.DEBUG) === 'true';
  if (!env.IR_TOKEN) {
    info('Signing in securely with GitHub...');
    const exchangeUrl = buildOidcExchangeUrl(env.IR_URL, debugEnabled);
    const workflowContext = await requestGithubWorkflowContext({
      githubToken: env.GITHUB_TOKEN,
      envSource,
      fetchImpl,
      debugEnabled,
    });
    env.IR_TOKEN = await exchangeOidcForToken({
      exchangeUrl,
      audience: DEFAULT_OIDC_AUDIENCE,
      branch: workflowContext.branch,
      workflowId: workflowContext.workflowId,
      envSource,
      fetchImpl,
      debugEnabled,
    });
    maskSecret(env.IR_TOKEN);
    exportVariable('IR_TOKEN', env.IR_TOKEN);
    info('Secure sign-in succeeded.');
  } else {
    debug(debugEnabled, 'Using provided API token.');
  }

  console.log(`Running PSE setup in ${env.MODE || 'native'} mode...`);
  saveState('pse_setup_started', 'true');
  if (runBootstrap(env, execFile)) {
    saveState('pse_setup_completed', 'true');
  } else {
    exportPassThroughEnv();
  }
}

if (require.main === module) {
  Promise.resolve()
    .then(async () => {
      if (!handleDeprecatedInputs()) {
        await run();
      }
    })
    .catch((error) => {
      reportFailure(error);
      process.exit(1);
    });
}

module.exports = {
  buildRuntimeEnv,
  exportPassThroughEnv,
  buildOidcExchangeUrl,
  exchangeOidcForToken,
  extractTokenFromExchangeResponse,
  matrixIdentity,
  requestGithubWorkflowContext,
  requestGithubOidcToken,
  reportFailure,
  runBootstrap,
  run,
};
