const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const {
  buildOidcExchangeUrl,
  buildRuntimeEnv,
  exchangeOidcForToken,
  extractTokenFromExchangeResponse,
  matrixIdentity,
  requestGithubWorkflowContext,
  requestGithubOidcToken,
  reportFailure,
  run,
} = require('./index');

test('buildOidcExchangeUrl defaults to /oidc/exchange', () => {
  assert.equal(
    buildOidcExchangeUrl('https://ir.example'),
    'https://ir.example/oidc/exchange',
  );
});

test('requestGithubWorkflowContext resolves numeric workflow ID and branch', async () => {
  const context = await requestGithubWorkflowContext({
    githubToken: 'github-api-token',
    envSource: {
      GITHUB_API_URL: 'https://github.example/api/v3',
      GITHUB_REPOSITORY: 'invisirisk/pse-action',
      GITHUB_RUN_ID: '987654',
      GITHUB_REF_NAME: 'fallback-branch',
    },
    fetchImpl: async (url, options) => {
      assert.equal(url, 'https://github.example/api/v3/repos/invisirisk/pse-action/actions/runs/987654');
      assert.equal(options.headers.Authorization, 'Bearer github-api-token');
      return {
        ok: true,
        status: 200,
        json: async () => ({ workflow_id: 12345, head_branch: 'feature/oidc-context' }),
      };
    },
  });

  assert.deepEqual(context, {
    branch: 'feature/oidc-context',
    workflowId: 12345,
  });
});

test('requestGithubWorkflowContext rejects runs without head_branch', async () => {
  await assert.rejects(async () => {
    await requestGithubWorkflowContext({
      githubToken: 'github-api-token',
      envSource: {
        GITHUB_REPOSITORY: 'invisirisk/pse-action',
        GITHUB_RUN_ID: '987654',
        GITHUB_REF_NAME: 'tag-that-must-not-be-used-as-a-branch',
      },
      fetchImpl: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ workflow_id: 12345, head_branch: null }),
      }),
    });
  }, /could not identify a branch.*tag or without a branch are not supported/);
});

test('requestGithubWorkflowContext includes the GitHub HTTP status in request errors', async () => {
  await assert.rejects(async () => {
    await requestGithubWorkflowContext({
      githubToken: 'github-api-token',
      envSource: {
        GITHUB_REPOSITORY: 'invisirisk/pse-action',
        GITHUB_RUN_ID: '987654',
      },
      fetchImpl: async () => ({ ok: false, status: 403 }),
    });
  }, /HTTP status 403/);
});

test('requestGithubWorkflowContext logs request exceptions only at debug level', async () => {
  const messages = [];
  const originalLog = console.log;
  console.log = (message) => messages.push(message);

  try {
    for (const debugEnabled of [false, true]) {
      await assert.rejects(async () => {
        await requestGithubWorkflowContext({
          githubToken: 'github-api-token',
          envSource: {
            GITHUB_REPOSITORY: 'invisirisk/pse-action',
            GITHUB_RUN_ID: '987654',
          },
          fetchImpl: async () => {
            throw new Error('socket closed unexpectedly');
          },
          debugEnabled,
        });
      }, /could not reach GitHub/);
    }
  } finally {
    console.log = originalLog;
  }

  assert.equal(
    messages.filter((message) => message === '::debug::GitHub workflow context request failed: socket closed unexpectedly').length,
    1,
  );
});

test('requestGithubOidcToken explains how to enable secure sign-in', async () => {
  await assert.rejects(async () => {
    await requestGithubOidcToken('invisirisk-oidc-validator', {});
  }, /requires permission to verify this workflow.*id-token: write/);
});

test('reportFailure creates a clear GitHub error annotation without a public error code', async () => {
  let oidcFailure;
  try {
    await requestGithubOidcToken('invisirisk-oidc-validator', {});
  } catch (error) {
    oidcFailure = error;
  }

  const messages = [];
  reportFailure(oidcFailure, (message) => messages.push(message));

  assert.equal(messages.length, 1);
  assert.match(messages[0], /^::error title=BAF requires secure sign-in access::/);
  assert.match(messages[0], /Add "id-token: write" to the workflow permissions/);
  assert.doesNotMatch(messages[0], /BAF-OIDC|Reference:/);
});

test('buildRuntimeEnv prefers the classification input over the environment', () => {
  const inputs = { api_url: 'https://ir.example', app_token: 'token', classification: ' OFF ' };
  const env = buildRuntimeEnv((name) => inputs[name] || '', { IR_CLASSIFICATION_MODE: 'native' });
  assert.equal(env.IR_CLASSIFICATION_MODE, 'off');

  const fromEnv = buildRuntimeEnv((name) => (name === 'api_url' ? 'https://ir.example' : ''), { IR_CLASSIFICATION_MODE: 'off' });
  assert.equal(fromEnv.IR_CLASSIFICATION_MODE, 'off');
});

test('buildRuntimeEnv rejects an unknown classification mode', () => {
  const inputs = { api_url: 'https://ir.example', classification: 'external' };
  assert.throws(
    () => buildRuntimeEnv((name) => inputs[name] || '', {}),
    /Invalid classification "external"\. Use one of: native, off\./,
  );
});

test('buildRuntimeEnv passes legacy_shared_ca only when true', () => {
  const base = { api_url: 'https://ir.example', app_token: 'token' };
  const on = buildRuntimeEnv((name) => ({ ...base, legacy_shared_ca: ' TRUE ' })[name] || '', {});
  assert.equal(on.PSE_LEGACY_SHARED_CA, 'true');

  const off = buildRuntimeEnv((name) => ({ ...base, legacy_shared_ca: 'false' })[name] || '', {});
  assert.equal(off.PSE_LEGACY_SHARED_CA, undefined);

  const unset = buildRuntimeEnv((name) => base[name] || '', {});
  assert.equal(unset.PSE_LEGACY_SHARED_CA, undefined);

  const fromEnv = buildRuntimeEnv((name) => base[name] || '', { PSE_LEGACY_SHARED_CA: 'true' });
  assert.equal(fromEnv.PSE_LEGACY_SHARED_CA, 'true');
});

test('buildRuntimeEnv rejects an invalid legacy_shared_ca value', () => {
  const inputs = { api_url: 'https://ir.example', legacy_shared_ca: 'yes' };
  assert.throws(
    () => buildRuntimeEnv((name) => inputs[name] || '', {}),
    /Invalid legacy_shared_ca "yes"\. Use true or false\./,
  );
});

test('run passes pse_image_tag through to the collector environment', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: 'token',
    debug: 'true',
    mode: 'sidecar',
    pse_image_tag: 'release-2026-05',
    collect_dependencies: 'true',
    workdir: '/workspace',
    github_token: '',
  };
  let bootstrapEnv;

  await run({
    bootstrap: async (env) => {
      bootstrapEnv = env;
    },
    inputReader: (name) => inputs[name] || '',
    envSource: { GITHUB_TOKEN: 'default-gh-token' },
  });

  assert.equal(bootstrapEnv.PSE_IMAGE_TAG, 'release-2026-05');
  assert.equal(bootstrapEnv.GITHUB_TOKEN, 'default-gh-token');
});

test('run resolves token from env fallback', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: '',
    debug: 'true',
    mode: 'sidecar',
    pse_image_tag: '',
    collect_dependencies: 'true',
    workdir: '/workspace',
    github_token: '',
  };
  let bootstrapEnv;

  await run({
    bootstrap: async (env) => {
      bootstrapEnv = env;
    },
    inputReader: (name) => inputs[name] || '',
    envSource: { GITHUB_TOKEN: 'default-gh-token', IR_TOKEN: 'fallback-token' },
  });

  assert.equal(bootstrapEnv.IR_TOKEN, 'fallback-token');
  assert.equal(bootstrapEnv.PSE_IMAGE_TAG, 'latest');
  assert.equal(bootstrapEnv.GITHUB_TOKEN, 'default-gh-token');
});

test('run logs use of a provided API token only at debug level', async () => {
  const messages = [];
  const originalLog = console.log;
  console.log = (message) => messages.push(message);

  try {
    for (const debugEnabled of ['false', 'true']) {
      await run({
        bootstrap: async () => {},
        inputReader: (name) => ({
          api_url: 'https://ir.example',
          app_token: 'provided-token',
          debug: debugEnabled,
          mode: 'native',
        })[name] || '',
        envSource: {},
      });
    }
  } finally {
    console.log = originalLog;
  }

  assert.equal(
    messages.filter((message) => message === '::debug::Using provided API token.').length,
    1,
  );
});

test('run exchanges GitHub OIDC for token when app_token is missing', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: '',
    debug: 'false',
    mode: 'native',
    github_token: 'github-api-token',
  };
  const githubEnvFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pse-action-')), 'env');
  const originalGithubEnv = process.env.GITHUB_ENV;
  process.env.GITHUB_ENV = githubEnvFile;
  const calls = [];
  let bootstrapEnv;

  try {
    await run({
      bootstrap: async (env) => {
        bootstrapEnv = env;
      },
      inputReader: (name) => inputs[name] || '',
      envSource: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
        GITHUB_REPOSITORY: 'invisirisk/pse-action',
        GITHUB_RUN_ID: '987654',
        GITHUB_REF_NAME: 'fallback-branch',
      },
      fetchImpl: async (url, options) => {
        calls.push({ url, options });
        if (url === 'https://api.github.com/repos/invisirisk/pse-action/actions/runs/987654') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ workflow_id: 12345, head_branch: 'feature/oidc-context' }),
          };
        }
        if (url.startsWith('https://token.actions.githubusercontent.com/id-token')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ value: 'github-oidc-token' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({ api_key: 'exchanged-runtime-token' }),
        };
      },
    });
  } finally {
    if (originalGithubEnv === undefined) {
      delete process.env.GITHUB_ENV;
    } else {
      process.env.GITHUB_ENV = originalGithubEnv;
    }
  }

  assert.equal(calls.length, 3);
  assert.equal(calls[0].options.headers.Authorization, 'Bearer github-api-token');
  assert.match(calls[1].url, /audience=invisirisk-oidc-validator/);
  assert.equal(calls[1].options.headers.Authorization, 'Bearer github-request-token');
  assert.equal(calls[2].url, 'https://ir.example/oidc/exchange');
  assert.deepEqual(JSON.parse(calls[2].options.body), {
    oidc_token: 'github-oidc-token',
    branch: 'feature/oidc-context',
    workflow_id: 12345,
  });
  assert.equal(bootstrapEnv.IR_TOKEN, 'exchanged-runtime-token');
  assert.match(fs.readFileSync(githubEnvFile, 'utf8'), /IR_TOKEN=exchanged-runtime-token/);
});

test('extractTokenFromExchangeResponse handles Lambda proxy response body', () => {
  const token = extractTokenFromExchangeResponse({
    statusCode: 200,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      success: true,
      project_id: '0ed5e5c5-823c-4d5c-bafa-d5962ee4738c',
      api_key: 'lambda-proxy-api-key',
    }),
  });

  assert.equal(token, 'lambda-proxy-api-key');
});

test('extractTokenFromExchangeResponse only accepts api_key', () => {
  assert.equal(extractTokenFromExchangeResponse({ access_token: 'ignored-token' }), '');
  assert.equal(extractTokenFromExchangeResponse({ data: { api_key: 'ignored-token' } }), '');
});

test('run throws helpful error when api_url is missing', async () => {
  await assert.rejects(async () => {
    await run({
      inputReader: (name) => {
        const inputs = {
          api_url: '',
          app_token: 'token',
          debug: 'true',
          mode: 'native',
          pse_image_tag: 'latest',
          collect_dependencies: 'true',
          workdir: '/workspace',
          github_token: '',
        };
        return inputs[name] || '';
      },
    });
  }, /Missing required input: api_url/);
});

test('run throws helpful error when GitHub workflow context is unavailable', async () => {
  await assert.rejects(async () => {
    await run({
      inputReader: (name) => {
        const inputs = {
          api_url: 'https://ir.example',
          app_token: '',
          debug: 'false',
          mode: 'native',
        };
        return inputs[name] || '';
      },
      envSource: {},
    });
  }, /requires permission to read this workflow run.*actions: read/);
});

test('exchangeOidcForToken explains an inactive project connection without exposing backend detail', async () => {
  let callCount = 0;

  await assert.rejects(async () => {
    await exchangeOidcForToken({
      exchangeUrl: 'https://ir.example/oidc/exchange',
      audience: 'invisirisk-oidc-validator',
      branch: 'develop',
      workflowId: 12345,
      envSource: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
      },
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ value: 'github-oidc-token' }),
          };
        }
        return {
          ok: false,
          status: 403,
          json: async () => ({ detail: 'repository is not mapped to project' }),
        };
      },
    });
  }, (error) => {
    assert.match(error.message, /not connected to an active BAF project/);
    assert.doesNotMatch(error.message, /repository is not mapped to project/);
    assert.match(error.message, /HTTP status 403/);
    return true;
  });
});

test('exchangeOidcForToken normalizes a Lambda proxy error for the user', async () => {
  let callCount = 0;

  await assert.rejects(async () => {
    await exchangeOidcForToken({
      exchangeUrl: 'https://ir.example/oidc/exchange',
      audience: 'invisirisk-oidc-validator',
      branch: 'develop',
      workflowId: 12345,
      envSource: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
      },
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ value: 'github-oidc-token' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => ({
            statusCode: 403,
            body: JSON.stringify({
              success: false,
              message: 'No active repository mapping found for repository',
            }),
          }),
        };
      },
    });
  }, (error) => {
    assert.match(error.message, /not connected to an active BAF project/);
    assert.doesNotMatch(error.message, /No active repository mapping/);
    assert.match(error.message, /HTTP status 403/);
    return true;
  });
});

test('exchangeOidcForToken hides malformed response details from the user', async () => {
  let callCount = 0;

  await assert.rejects(async () => {
    await exchangeOidcForToken({
      exchangeUrl: 'https://ir.example/oidc/exchange',
      audience: 'invisirisk-oidc-validator',
      branch: 'develop',
      workflowId: 12345,
      envSource: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
      },
      fetchImpl: async () => {
        callCount += 1;
        if (callCount === 1) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ value: 'github-oidc-token' }),
          };
        }
        return {
          ok: true,
          status: 200,
          json: async () => {
            throw new Error('invalid json');
          },
        };
      },
    });
  }, /unexpected secure sign-in response/);
});

test('run derives generic matrix job parameters for the collector', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: 'token',
    github_token: '',
    matrix_obj: JSON.stringify({ name: 'ubuntu-2204', base_image: 'ubuntu:22.04' }, null, 2),
  };
  let bootstrapEnv;

  await run({
    bootstrap: async (env) => {
      bootstrapEnv = env;
    },
    inputReader: (name) => inputs[name] || '',
    envSource: { GITHUB_TOKEN: 'default-gh-token', GITHUB_JOB: 'build' },
  });

  assert.equal(bootstrapEnv.PSE_JOB_LABEL, 'build ubuntu-2204');
  assert.match(bootstrapEnv.PSE_JOB_IDENTIFIER, /^build matrix-[0-9a-f]{8}$/);
});

test('run forwards explicit generic job parameters without matrix decoration', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: 'token',
    github_token: '',
    job_identifier: 'customer-build-linux',
    job_label: 'Customer Build Linux',
    matrix_obj: JSON.stringify({ name: 'ubuntu-2204' }),
  };
  let bootstrapEnv;

  await run({
    bootstrap: async (env) => {
      bootstrapEnv = env;
    },
    inputReader: (name) => inputs[name] || '',
    envSource: { GITHUB_TOKEN: 'default-gh-token', GITHUB_JOB: 'build' },
  });

  assert.equal(bootstrapEnv.PSE_JOB_IDENTIFIER, 'customer-build-linux');
  assert.equal(bootstrapEnv.PSE_JOB_LABEL, 'Customer Build Linux');
});

test('matrixIdentity separates the stable scan key from the readable scan label', () => {
  const labeled = matrixIdentity(JSON.stringify({ label: 'Linux AMD64', name: 'ubuntu-2204' }));
  assert.equal(labeled.scanLabel, 'Linux AMD64');
  assert.match(labeled.scanKey, /^matrix-[0-9a-f]{8}$/);

  const named = matrixIdentity(JSON.stringify({ name: 'rockylinux-8' }, null, 2));
  assert.equal(named.scanLabel, 'rockylinux-8');
  assert.match(named.scanKey, /^matrix-[0-9a-f]{8}$/);

  const fallback = matrixIdentity(JSON.stringify({ os: 'ubuntu-latest', node: 20 }));
  assert.equal(fallback.scanLabel, fallback.scanKey);
  assert.equal(fallback.scanKey, matrixIdentity(JSON.stringify({ os: 'ubuntu-latest', node: 20 })).scanKey);
});

test('run derives both job values from GITHUB_JOB without explicit inputs', async () => {
  const inputs = {
    api_url: 'https://ir.example',
    app_token: 'token',
    github_token: '',
  };
  let bootstrapEnv;

  await run({
    bootstrap: async (env) => {
      bootstrapEnv = env;
    },
    inputReader: (name) => inputs[name] || '',
    envSource: { GITHUB_TOKEN: 'default-gh-token', GITHUB_JOB: 'build' },
  });

  assert.equal(bootstrapEnv.PSE_JOB_LABEL, 'build');
  assert.equal(bootstrapEnv.PSE_JOB_IDENTIFIER, 'build');
});

test('buildRuntimeEnv rejects job values the setup API would reject', () => {
  const build = (inputs, envSource = {}) => buildRuntimeEnv((name) => ({ api_url: 'https://ir.example', ...inputs })[name] || '', envSource);

  assert.throws(() => build({ job_identifier: 'a'.repeat(256) }), /Invalid job_identifier: must be at most 255 characters \(got 256\)\./);
  assert.throws(() => build({ job_label: 'build\u0007' }), /Invalid job_label: must not contain control characters\./);
  assert.throws(() => build({ job_label: 'tab\there' }), /Invalid job_label: must not contain control characters\./);
  assert.throws(() => build({ job_label: 'del\u007f' }), /Invalid job_label: must not contain control characters\./);
  assert.throws(() => build({}, { GITHUB_JOB: 'j'.repeat(256) }), /Invalid job_identifier/);

  const ok = build({ job_identifier: 'é'.repeat(255), job_label: 'Build — Linux 🐧' });
  assert.equal(ok.PSE_JOB_IDENTIFIER, 'é'.repeat(255));
  assert.equal(ok.PSE_JOB_LABEL, 'Build — Linux 🐧');
  assert.equal(build({ job_label: '😀'.repeat(255) }).PSE_JOB_LABEL.length, 510);
});

test('run rejects an exchanged token containing a line break before logging or exporting it', async (t) => {
  const githubEnvFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pse-action-')), 'env');
  const originalGithubEnv = process.env.GITHUB_ENV;
  process.env.GITHUB_ENV = githubEnvFile;
  t.after(() => {
    if (originalGithubEnv === undefined) {
      delete process.env.GITHUB_ENV;
    } else {
      process.env.GITHUB_ENV = originalGithubEnv;
    }
  });
  const logged = [];
  t.mock.method(console, 'log', (message) => logged.push(String(message)));
  let bootstrapped = false;

  await assert.rejects(
    run({
      bootstrap: async () => {
        bootstrapped = true;
      },
      inputReader: (name) => ({ api_url: 'https://ir.example', github_token: 'github-api-token' })[name] || '',
      envSource: {
        ACTIONS_ID_TOKEN_REQUEST_URL: 'https://token.actions.githubusercontent.com/id-token',
        ACTIONS_ID_TOKEN_REQUEST_TOKEN: 'github-request-token',
        GITHUB_REPOSITORY: 'invisirisk/pse-action',
        GITHUB_RUN_ID: '987654',
      },
      fetchImpl: async (url) => {
        if (url.includes('/actions/runs/')) {
          return { ok: true, status: 200, json: async () => ({ workflow_id: 1, head_branch: 'main' }) };
        }
        if (url.includes('id-token')) {
          return { ok: true, status: 200, json: async () => ({ value: 'oidc' }) };
        }
        return { ok: true, status: 200, json: async () => ({ api_key: 'runtime\nEXTRA=1' }) };
      },
    }),
    /Refusing to export "IR_TOKEN": the name or value contains a line break\./,
  );
  assert.equal(bootstrapped, false);
  assert.equal(fs.existsSync(githubEnvFile), false);
  assert.equal(logged.some((line) => line.includes('EXTRA=1')), false);
});
