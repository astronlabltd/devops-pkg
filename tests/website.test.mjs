import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { run } from '../deploy/website.mjs';
import { lintFile } from '../scripts/hub-lint.mjs';
import { parseWorkflow } from '../scripts/workflow-yaml.mjs';

const version = '11111111-1111-4111-8111-111111111111';
const older = '22222222-2222-4222-8222-222222222222';
const account = '0'.repeat(32);
const base = 'https://api.cloudflare.com/client/v4';

function sandbox(t, entries = [['index.html', '<h1>Example</h1>']]) {
  const root = mkdtempSync(join(process.cwd(), '.website-test-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const temp = join(root, 'temp');
  const workspace = join(root, 'workspace');
  mkdirSync(join(temp, 'incoming'), { recursive: true });
  mkdirSync(workspace);
  const output = join(root, 'output');
  const summary = join(root, 'summary');
  writeFileSync(output, '');
  writeFileSync(summary, '');
  const archive = join(temp, 'incoming/build.tar');
  function pack(files = entries) {
    const script = `import io, json, os, tarfile
from pathlib import Path
archive = Path(os.environ['ARCHIVE'])
files = json.loads(os.environ['FILES'])
with tarfile.open(archive, 'x', format=tarfile.PAX_FORMAT) as tar:
    for name, text in [['.devops/deploy.json', '{"target":"none"}'], *files]:
        data = text.encode()
        info = tarfile.TarInfo(name)
        info.size = len(data)
        info.mtime = 0
        info.uid = info.gid = 0
        tar.addfile(info, io.BytesIO(data))
digest = __import__('hashlib').sha256(archive.read_bytes()).hexdigest()
archive.with_suffix('.tar.sha256').write_text(digest + '  build.tar\\n')
print(digest)
`;
    rmSync(archive, { force: true });
    const result = spawnSync('python3', ['-I', '-c', script], {
      encoding: 'utf8', env: { PATH: process.env.PATH, ARCHIVE: archive, FILES: JSON.stringify(files) }
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  }
  const digest = pack();
  const env = {
    MODE: 'upload', ARTIFACT: 'build-1-2', EXPECTED: digest,
    WORKER: 'example-site', ACCOUNT_ID: account, DOMAIN: '',
    COMPATIBILITY_DATE: '2025-01-01', HTML_HANDLING: 'auto-trailing-slash',
    NOT_FOUND_HANDLING: 'none', VERSION: '', CLOUDFLARE_API_TOKEN: 'test-token',
    RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, GITHUB_OUTPUT: output,
    GITHUB_STEP_SUMMARY: summary, GITHUB_REPOSITORY: 'example-org/example-site',
    GITHUB_SHA: 'a'.repeat(40), PATH: process.env.PATH,
    CLOUDFLARE_API_BASE_URL: 'https://ignored.example.test'
  };
  return { root, temp, workspace, output, summary, archive, env, pack };
}

function uploadRecord(id = version, preview = 'https://example-site.example.workers.dev') {
  return JSON.stringify({ type: 'version-upload', version_id: id, preview_url: preview }) + '\n';
}

function successfulWrangler(record = uploadRecord()) {
  return (_command, _args, options) => {
    if (!options.env.WRANGLER_OUTPUT_FILE_PATH.endsWith('wrangler-output.ndjson')) return { status: 1 };
    if (record) writeFileSync(options.env.WRANGLER_OUTPUT_FILE_PATH, record);
    return { status: 0, stdout: 'hidden success output', stderr: '' };
  };
}

function response(status, data) {
  return { ok: status >= 200 && status < 300, status, text: async () => JSON.stringify(data) };
}

function liveEnv(box, extra = {}) {
  return {
    ...box.env, MODE: 'go-live', ARTIFACT: '', EXPECTED: '', COMPATIBILITY_DATE: '',
    VERSION: version, DOMAIN: '', ...extra
  };
}

function apiFixture({ domains = [], before = [{ version_id: older, percentage: 100 }], after, versionResult, failAt } = {}) {
  const calls = [];
  const knownDomains = [...domains];
  let deploymentGets = 0;
  const fetch = async (url, options) => {
    const parsed = new URL(url);
    const call = { method: options.method, path: parsed.pathname + parsed.search, body: options.body ? JSON.parse(options.body) : undefined, options };
    calls.push(call);
    if (failAt?.(call)) return response(409, { success: false, errors: [{ code: 1005, message: 'conflict user@example.com' }] });
    if (parsed.pathname.includes('/versions/'))
      return response(200, { success: true, result: versionResult ?? { id: version, metadata: { annotations: { 'workers/message': 'example-org/example-site@' + 'a'.repeat(40) } } } });
    if (parsed.pathname.endsWith('/workers/domains')) {
      if (call.method === 'PUT') {
        knownDomains.push({ hostname: call.body.hostname, service: call.body.service });
        return response(200, { success: true, result: { hostname: call.body.hostname, service: call.body.service } });
      }
      return response(200, { success: true, result: knownDomains });
    }
    if (parsed.pathname.endsWith('/deployments')) {
      if (call.method === 'POST') return response(200, { success: true, result: {} });
      const selected = deploymentGets++ === 0 ? before : (after ?? [{ version_id: version, percentage: 100 }]);
      return response(200, { success: true, result: { deployments: [{ versions: selected }] } });
    }
    return response(404, { success: false, errors: [{ code: 0, message: 'unexpected request' }] });
  };
  return { calls, fetch };
}

test('input validation refuses malformed and irrelevant values before touching the site', async t => {
  const box = sandbox(t);
  const bad = [
    { MODE: 'deploy' }, { WORKER: 'example-site-production' }, { WORKER: 'Example-site' },
    { DOMAIN: 'www.example.com' },
    { ACCOUNT_ID: 'A'.repeat(32) }, { DOMAIN: 'https://www.example.com' },
    { DOMAIN: 'www.example.com:443' }, { DOMAIN: '*.example.com' },
    { ARTIFACT: '../build-1-2' }, { EXPECTED: 'f'.repeat(63) },
    { COMPATIBILITY_DATE: '2025-02-30' }, { HTML_HANDLING: 'bad' }, { NOT_FOUND_HANDLING: 'bad' },
    { VERSION: version }, { CLOUDFLARE_API_TOKEN: '' },
    { GITHUB_SHA: 'a'.repeat(39) }, { GITHUB_REPOSITORY: 'one' }
  ];
  for (const changed of bad) {
    await assert.rejects(run({ ...box.env, ...changed }, { wrangler: () => assert.fail('Wrangler ran') }));
    assert.equal(existsSync(join(box.temp, 'website')), false);
  }
  await assert.rejects(run({ ...box.env, EXPECTED: 'f'.repeat(64) }, { wrangler: () => assert.fail('Wrangler ran') }), /Build digest mismatch/);
  assert.equal(existsSync(join(box.temp, 'website')), false);
  const live = liveEnv(box);
  for (const changed of [{ VERSION: 'bad' }, { ARTIFACT: 'build-1-2' }, { CLOUDFLARE_API_TOKEN: '' }])
    await assert.rejects(run({ ...live, ...changed }, { fetch: () => assert.fail('fetch ran') }));
});

test('check config is static-only, omits the manifest, never passes a token, and cleans up', async t => {
  const box = sandbox(t, [
    ['index.html', 'ok'], ['assets/main.css', 'body{}'],
    ['.well-known/security.txt', 'Contact: https://example.com'], ['.assetsignore', 'draft/']
  ]);
  const env = { ...box.env, MODE: 'check' };
  let config, files, captured;
  await run(env, { wrangler: (command, args, options) => {
    captured = { command, args, options };
    config = JSON.parse(readFileSync(join(options.cwd, 'wrangler.json'), 'utf8'));
    files = ['index.html', 'assets/main.css', '.well-known/security.txt', '.assetsignore']
      .map(path => readFileSync(join(options.cwd, 'site', path), 'utf8'));
    assert.equal(existsSync(join(options.cwd, 'site/.devops/deploy.json')), false);
    return { status: 0, stdout: 'success output must stay hidden' };
  } });
  assert.equal(config.name, 'example-site');
  assert.equal(config.account_id, account);
  assert.equal(config.compatibility_date, '2025-01-01');
  assert.deepEqual(config.assets, {
    directory: './site', html_handling: 'auto-trailing-slash', not_found_handling: 'none'
  });
  assert.deepEqual(Object.keys(config).sort(), ['account_id', 'assets', 'compatibility_date', 'name']);
  assert.equal(config.main, undefined);
  assert.equal(config.routes, undefined);
  assert.equal(config.workers_dev, undefined);
  assert.equal(config.observability, undefined);
  assert.deepEqual(files, ['ok', 'body{}', 'Contact: https://example.com', 'draft/']);
  assert.deepEqual(captured.args, ['versions', 'upload', '--config', 'wrangler.json', '--message', 'example-org/example-site@' + 'a'.repeat(40), '--dry-run']);
  assert.equal(captured.command, join(box.workspace, 'hub/deploy/wrangler/node_modules/.bin/wrangler'));
  assert.equal(captured.options.cwd, join(box.temp, 'website'));
  assert.equal(captured.options.env.CLOUDFLARE_API_TOKEN, undefined);
  assert.equal(captured.options.env.CLOUDFLARE_ACCOUNT_ID, undefined);
  assert.equal(captured.options.env.CLOUDFLARE_API_BASE_URL, undefined);
  assert.equal(captured.options.env.HOME, captured.options.cwd);
  assert.equal(captured.options.env.CI, 'true');
  assert.equal(captured.options.env.WRANGLER_SEND_METRICS, 'false');
  assert.ok(captured.options.env.WRANGLER_OUTPUT_FILE_PATH.startsWith(captured.options.cwd));
  assert.equal(existsSync(join(box.temp, 'website')), false);
});

test('upload reads one version record, writes output and summary, and cleans temp files', async t => {
  const box = sandbox(t, [['index.html', 'page'], ['nested/asset.txt', 'asset']]);
  let captured;
  const uploaded = await run(box.env, { wrangler: (command, args, options) => {
    captured = { command, args, env: options.env };
    writeFileSync(options.env.WRANGLER_OUTPUT_FILE_PATH, uploadRecord());
    return { status: 0, stdout: 'do not print this' };
  } });
  assert.equal(uploaded, version);
  assert.equal(captured.env.CLOUDFLARE_API_TOKEN, 'test-token');
  assert.equal(captured.env.CLOUDFLARE_ACCOUNT_ID, account);
  assert.equal(captured.env.CLOUDFLARE_API_BASE_URL, undefined);
  assert.match(readFileSync(box.output, 'utf8'), new RegExp('^version=' + version + '\n$'));
  const summary = readFileSync(box.summary, 'utf8');
  assert.match(summary, /Nothing is live yet/);
  assert.match(summary, /Files: 2/);
  assert.match(summary, /Run `go-live` with version/);
  assert.match(summary, /https:\/\/example-site\.example\.workers\.dev/);
  assert.equal(existsSync(join(box.temp, 'website')), false);
});

test('long PAX paths publish and malformed version output fails with cleanup', async t => {
  const longPath = 'assets/' + 'long-name-'.repeat(14) + 'bundle.css';
  const box = sandbox(t, [[longPath, 'css']]);
  let published;
  await run(box.env, { wrangler: (_command, _args, options) => {
    published = readFileSync(join(options.cwd, 'site', longPath), 'utf8');
    writeFileSync(options.env.WRANGLER_OUTPUT_FILE_PATH, uploadRecord());
    return { status: 0 };
  } });
  assert.equal(published, 'css');
  assert.equal(existsSync(join(box.temp, 'website')), false);
  for (const record of ['', uploadRecord(version) + uploadRecord(older), uploadRecord('bad'), uploadRecord(version, 'http://example.test')]) {
    await assert.rejects(run(box.env, { wrangler: successfulWrangler(record) }));
    assert.equal(existsSync(join(box.temp, 'website')), false);
  }
});

test('hidden paths, top-level worker and empty sites are refused and cleaned', async t => {
  for (const files of [
    [['.env', 'secret']], [['.git/config', 'x']], [['nested/.private', 'x']],
    [['_worker.js', 'export default {}']], []
  ]) {
    const box = sandbox(t, files);
    await assert.rejects(run(box.env, { wrangler: () => assert.fail('Wrangler ran') }));
    assert.equal(existsSync(join(box.temp, 'website')), false);
  }
});

test('Wrangler failures show only the last 40 redacted lines and still clean up', async t => {
  const box = sandbox(t);
  await assert.rejects(run(box.env, { wrangler: () => ({
    status: 1, stdout: Array.from({ length: 45 }, (_, i) => 'line ' + i).join('\n') + '\ncontact someone@example.com'
  }) }), error => {
    assert.match(error.message, /line 6/);
    assert.doesNotMatch(error.message, /line 5\b/);
    assert.match(error.message, /contact \(hidden\)/);
    assert.doesNotMatch(error.message, /someone@example.com/);
    return true;
  });
  assert.equal(existsSync(join(box.temp, 'website')), false);
});

test('go-live validates every preflight before writing, including all DNS record types', async t => {
  const cases = [
    { failAt: call => call.method === 'GET' && call.path.includes('/versions/'), methods: ['GET'] },
    { versionResult: { id: older }, methods: ['GET'] },
    { domains: [{ hostname: 'www.example.com', service: 'other-site' }], methods: ['GET', 'GET'], domain: 'www.example.com' },
    ...['A', 'AAAA', 'CNAME'].map(type => ({
      methods: ['GET', 'GET'], domain: 'www.example.com', resolve: async (_host, asked) => asked === type ? ['192.0.2.1'] : []
    })),
    { methods: ['GET', 'GET'], domain: 'www.example.com', resolve: async () => { const error = Error('temporary'); error.code = 'EAI_AGAIN'; throw error; } },
    { before: [], methods: ['GET', 'GET'] }
  ];
  for (const scenario of cases) {
    const box = sandbox(t);
    const domain = scenario.domain ?? '';
    const api = apiFixture(scenario);
    await assert.rejects(run(liveEnv(box, { DOMAIN: domain }), {
      fetch: api.fetch, resolve: scenario.resolve ?? (async () => [])
    }));
    assert.deepEqual(api.calls.map(call => call.method), scenario.methods);
    assert.equal(api.calls.some(call => ['POST', 'PUT'].includes(call.method)), false);
  }
});

test('go-live applies 100 percent after preflight, verifies it, then attaches the domain', async t => {
  const box = sandbox(t);
  const api = apiFixture({
    domains: [],
    before: [{ version_id: older, percentage: 50 }, { version_id: '33333333-3333-4333-8333-333333333333', percentage: 50 }]
  });
  const dns = [];
  await run(liveEnv(box, { DOMAIN: 'www.example.com' }), {
    fetch: api.fetch, wrangler: () => assert.fail('go-live must not call Wrangler'),
    resolve: async (_host, type) => {
      dns.push(type);
      if (type === 'A') { const error = Error('no A'); error.code = 'ENOTFOUND'; throw error; }
      if (type === 'AAAA') { const error = Error('no AAAA'); error.code = 'ENODATA'; throw error; }
      return [];
    }
  });
  assert.deepEqual(api.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST', 'GET', 'PUT', 'GET']);
  const script = '/accounts/' + account + '/workers/scripts/example-site';
  assert.deepEqual(api.calls.map(call => call.method + ' ' + call.path), [
    'GET /client/v4' + script + '/versions/' + version,
    'GET /client/v4/accounts/' + account + '/workers/domains?hostname=www.example.com',
    'GET /client/v4' + script + '/deployments',
    'POST /client/v4' + script + '/deployments',
    'GET /client/v4' + script + '/deployments',
    'PUT /client/v4/accounts/' + account + '/workers/domains',
    'GET /client/v4/accounts/' + account + '/workers/domains?hostname=www.example.com'
  ]);
  for (const call of api.calls) {
    assert.equal(call.options.redirect, 'error');
    assert.ok(call.options.signal);
    assert.equal(call.options.headers.authorization, 'Bearer test-token');
  }
  assert.deepEqual(dns.sort(), ['A', 'AAAA', 'CNAME']);
  assert.deepEqual(api.calls[3].body, { strategy: 'percentage', versions: [{ version_id: version, percentage: 100 }] });
  assert.equal(JSON.stringify(api.calls).includes('override_'), false);
  assert.equal(JSON.stringify(api.calls).includes('"force"'), false);
  const summary = readFileSync(box.summary, 'utf8');
  assert.match(summary, /example-org\/example-site@a{40}/);
  assert.match(summary, new RegExp(older));
  assert.match(summary, /50%/);
  assert.match(summary, /Going back means running `go-live`/);
  assert.match(summary, /www\.example\.com.*attached/);
  assert.match(readFileSync(box.output, 'utf8'), new RegExp('version=' + version));
});

test('already-live is a no-op; a wrong post-deploy version fails before domain attach', async t => {
  const box = sandbox(t);
  const already = apiFixture({ before: [{ version_id: version, percentage: 100 }] });
  await run(liveEnv(box), { fetch: already.fetch });
  assert.deepEqual(already.calls.map(call => call.method), ['GET', 'GET', 'GET']);
  assert.match(readFileSync(box.summary, 'utf8'), /already live at 100%/);

  const wrong = apiFixture({ after: [{ version_id: older, percentage: 100 }] });
  await assert.rejects(run(liveEnv(box, { DOMAIN: 'www.example.com' }), {
    fetch: wrong.fetch, resolve: async () => []
  }), /did not become exactly/);
  assert.deepEqual(wrong.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST', 'GET']);
});

test('a domain already attached to this Worker skips DNS and the domain write', async t => {
  const box = sandbox(t);
  const api = apiFixture({ domains: [{ hostname: 'www.example.com', service: 'example-site' }] });
  const dns = [];
  await run(liveEnv(box, { DOMAIN: 'www.example.com' }), {
    fetch: api.fetch, resolve: async (_host, type) => { dns.push(type); return []; }
  });
  assert.deepEqual(api.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST', 'GET']);
  assert.deepEqual(dns, []);
  assert.match(readFileSync(box.summary, 'utf8'), /already attached/);
});

test('a domain 409 reports the version live and hides emails', async t => {
  const box = sandbox(t);
  const api = apiFixture({ failAt: call => call.method === 'PUT' });
  await assert.rejects(run(liveEnv(box, { DOMAIN: 'www.example.com' }), {
    fetch: api.fetch, resolve: async () => []
  }), error => {
    assert.match(error.message, /Version .* is live but address .* was not attached/);
    assert.match(error.message, /PUT domain failed with HTTP 409: 1005: conflict \(hidden\)/);
    assert.doesNotMatch(error.message, /user@example.com|test-token/);
    return true;
  });
  assert.deepEqual(api.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST', 'GET', 'PUT']);
  assert.equal(JSON.stringify(api.calls).includes('override_'), false);
  assert.equal(JSON.stringify(api.calls).includes('"force"'), false);
});

test('Cloudflare responses require success JSON and redact error details', async t => {
  const box = sandbox(t);
  for (const [reply, hasCode] of [
    [response(200, { success: false, errors: [{ code: 42, message: 'denied admin@example.com' }] }), true],
    [{ ok: true, status: 200, text: async () => 'not json' }, false]
  ]) {
    await assert.rejects(run(liveEnv(box), { fetch: async () => reply }), error => {
      assert.match(error.message, /GET version failed with HTTP 200/);
      assert.doesNotMatch(error.message, /admin@example.com|test-token/);
      assert.equal(error.message.includes('42:'), hasCode);
      return true;
    });
  }
});

test('website workflow has a fixed shape and lint rejects a changed .yaml copy', () => {
  const text = readFileSync('.github/workflows/website.yml', 'utf8');
  const { root } = parseWorkflow(text);
  const release = parseWorkflow(readFileSync('.github/workflows/release.yml', 'utf8')).root;
  assert.deepEqual(Object.keys(root.jobs), ['website']);
  assert.equal(root.env.HUB_REF, release.env.HUB_REF);
  assert.equal(root.permissions.contents, 'read');
  // A manual run from another branch must not publish either.
  assert.equal(root.jobs.website.if, "(github.event_name == 'workflow_dispatch' || github.event_name == 'push') && " +
    "github.ref == format('refs/heads/{0}', github.event.repository.default_branch)");
  assert.equal(root.jobs.website['runs-on'], 'ubuntu-24.04');
  assert.equal(root.jobs.website.outputs.version, '${{ steps.website.outputs.version }}');
  assert.deepEqual(lintFile('.github/workflows/website.yml', text), []);
  const selfTest = parseWorkflow(readFileSync('.github/workflows/self-test.yml', 'utf8')).root;
  assert.equal(selfTest.jobs.website.uses, './.github/workflows/website.yml');
  assert.equal(selfTest.jobs.website.with.mode, 'check');
  assert.equal(selfTest.jobs.website.secrets, undefined);
  const changed = text.replace('not-found-handling:', 'not-found-mode:');
  assert.match(lintFile('.github/workflows/website.yaml', changed).join('\n'), /reviewed static website job exactly/);
});
