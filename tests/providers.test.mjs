// Provider tests. Each one talks to a real HTTP server on this machine. No test reaches the internet.
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DevPilotError } from '../src/lib/util.mjs';
import { azureRepository, azureState, evaluationState, voteState } from '../src/providers/azure-devops.mjs';
import { checkState, githubRepository, reviewState } from '../src/providers/github.mjs';
import { parseRemote } from '../src/providers/http.mjs';
import { ProviderError, createProvider } from '../src/providers/index.mjs';

// Built at run time, so that this file holds nothing that looks like a credential.
const fakeToken = () => ['gh', 'p_', randomBytes(20).toString('hex')].join('');
const fakePat = () => randomBytes(26).toString('hex');
const login = (secret) => ['someone', ':', secret, '@'].join('');

const REPO = '/repos/paper-lantern-demo/teapot';
const AZ = '/copper-spoon-demo/Tea%20Shop/_apis';
const AZ_REPO = `${AZ}/git/repositories/tea%20pot`;
const PROJECT_ID = '11111111-2222-4333-8444-555555555555';
const REPO_ID = '99999999-8888-4777-8666-555555555555';

/** Start a server. handler(request) returns { status, headers, body }, or 'drop' to cut the connection, or 'hang'. */
async function serve(t, handler) {
  const requests = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const text = Buffer.concat(chunks).toString();
      const entry = { method: req.method, raw: req.url, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body: text ? JSON.parse(text) : null };
      requests.push(entry);
      const answer = handler(entry, requests.length) ?? { status: 404, body: { message: 'Not Found' } };
      if (answer === 'hang') return;
      if (answer === 'drop') { req.socket.destroy(); return; }
      const { status = 200, headers = {}, body = {} } = answer;
      res.writeHead(status, { 'content-type': 'application/json', ...headers });
      res.end(typeof body === 'string' ? body : JSON.stringify(body));
    });
  });
  await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const sleeper = () => { const waits = []; return { waits, sleep: async (ms) => { waits.push(ms); } }; };
const remote = (url) => ({ try: (args) => { assert.deepEqual(args, ['remote', 'get-url', 'origin']); return url; } });

async function github(t, handler, extra = {}) {
  const token = fakeToken();
  const server = await serve(t, handler);
  const { waits, sleep } = sleeper();
  const provider = await createProvider({ provider: 'github', remote: 'origin', github: { repository: 'paper-lantern-demo/teapot' } }, { env: { GITHUB_TOKEN: token }, baseUrl: server.url, sleep, ...extra });
  return { ...server, provider, token, waits };
}
async function azure(t, handler, extra = {}) {
  const token = fakePat();
  const server = await serve(t, handler);
  const { waits, sleep } = sleeper();
  const provider = await createProvider({ provider: 'azure-devops', remote: 'origin', azure: { organization: 'copper-spoon-demo', project: 'Tea Shop', repository: 'tea pot' } }, { env: { AZURE_DEVOPS_EXT_PAT: token }, baseUrl: server.url, sleep, ...extra });
  return { ...server, provider, token, waits };
}

const ghPr = (n, over = {}) => ({
  number: n, html_url: `https://github.com/paper-lantern-demo/teapot/pull/${n}`, title: `Change ${n}`, state: 'open', draft: false,
  head: { ref: 'feature/a', sha: 'a'.repeat(40), repo: { full_name: 'paper-lantern-demo/teapot' } }, base: { ref: 'main', sha: 'b'.repeat(40) },
  user: { id: 1, login: 'author-one' }, merged_at: null, merge_commit_sha: 'c'.repeat(40), updated_at: '2026-01-02T03:04:05Z', requested_reviewers: [], requested_teams: [], ...over,
});
/** Answers for one pull request and everything read along with it. */
const ghDetail = (pr, { reviews = [], runs = [], status = { state: 'pending', total_count: 0, statuses: [] } } = {}) => (r) => {
  if (r.path === `${REPO}/pulls/${pr.number}`) return { body: pr };
  if (r.path === `${REPO}/pulls/${pr.number}/reviews`) return { body: reviews };
  if (r.path.endsWith('/check-runs')) return { body: { total_count: runs.length, check_runs: runs } };
  if (r.path.endsWith('/status')) return { body: status };
  return null;
};
const azPr = (n, over = {}) => ({
  pullRequestId: n, status: 'active', mergeStatus: 'succeeded', title: `Change ${n}`, isDraft: false, creationDate: '2026-01-02T03:04:05Z',
  sourceRefName: 'refs/heads/feature/a', targetRefName: 'refs/heads/main', reviewers: [],
  lastMergeSourceCommit: { commitId: 'a'.repeat(40) }, lastMergeTargetCommit: { commitId: 'b'.repeat(40) }, lastMergeCommit: { commitId: 'c'.repeat(40) },
  repository: { id: REPO_ID, project: { id: PROJECT_ID } }, ...over,
});
const policy = (settings, over = {}) => ({ id: 1, isEnabled: true, isBlocking: true, isDeleted: false, settings, type: { displayName: 'Some policy' }, ...over });
const azDetail = (pr, evaluations = []) => (r) => {
  if (r.path === `${AZ_REPO}/pullrequests/${pr.pullRequestId}`) return { body: pr };
  if (r.path === `${AZ}/policy/evaluations`) return { body: { value: evaluations } };
  return null;
};

async function rejects(promise, kind, ...secrets) {
  let error = null;
  try { await promise; } catch (e) { error = e; }
  assert.ok(error instanceof ProviderError, `expected a ProviderError, got ${error}`);
  assert.ok(error instanceof DevPilotError);
  assert.equal(error.code, 'PROVIDER');
  assert.equal(error.kind, kind, error.message);
  const everything = `${error.message} ${error.stack} ${JSON.stringify(error)} ${JSON.stringify(error.cause ?? null)}`;
  for (const s of secrets) {
    assert.ok(!everything.includes(s), 'the error contains a token');
    assert.ok(!everything.includes(Buffer.from(`:${s}`).toString('base64')), 'the error contains an encoded token');
  }
  return error;
}

test('configuration: unknown providers and repositories are refused', async () => {
  const no = (config, options) => assert.rejects(createProvider(config, { env: {}, ...options }), { code: 'NO_PROVIDER' });
  await no({ provider: 'none' });
  await no(undefined);
  await no({ provider: 'github', github: { repository: '' } }, { git: remote(null) });
  await no({ provider: 'github', github: { repository: '../x' } });
  await no({ provider: 'github', github: { repository: 'a/b/c' } });
  await no({ provider: 'azure-devops', azure: { organization: 'copper-spoon-demo', project: '', repository: '' } }, { git: remote('https://github.com/paper-lantern-demo/teapot') });
  await no({ provider: 'azure-devops', azure: { organization: 'https://dev.azure.com/x', project: 'p', repository: 'r' } });
  await no({ provider: 'azure-devops', azure: { organization: '..', project: 'p', repository: 'r' } });
});

test('configuration: the address must be https, or http on this machine', async () => {
  const make = (baseUrl) => createProvider({ provider: 'github', github: { repository: 'paper-lantern-demo/teapot' } }, { env: {}, baseUrl });
  for (const bad of ['http://api.example.test', 'ftp://127.0.0.1', 'nonsense', 'https://user:pw@api.example.test', 'http://127.0.0.1.example.test', 'http://localhost.example.test']) {
    await assert.rejects(make(bad), { code: 'NO_PROVIDER' }, bad);
  }
  for (const good of ['https://api.example.test', 'http://127.0.0.1:1', 'http://localhost:1']) assert.equal((await make(good)).live, true);
});

test('GitHub remotes', () => {
  const of = (url) => githubRepository(parseRemote(url));
  const main = { host: 'github.com', owner: 'paper-lantern-demo', repo: 'teapot' };
  for (const url of [
    'https://github.com/paper-lantern-demo/teapot', 'https://github.com/paper-lantern-demo/teapot.git', 'https://github.com/paper-lantern-demo/teapot/', 'https://www.github.com/paper-lantern-demo/teapot',
    `https://${login(fakeToken())}github.com/paper-lantern-demo/teapot.git`, 'git@github.com:paper-lantern-demo/teapot.git', 'github.com:paper-lantern-demo/teapot',
    'ssh://git@github.com/paper-lantern-demo/teapot.git', 'ssh://git@github.com:22/paper-lantern-demo/teapot.git', 'ssh://git@ssh.github.com:443/paper-lantern-demo/teapot.git',
  ]) assert.deepEqual(of(url), main, url.replace(/:[^/]*@/, ':...@'));
  assert.deepEqual(of('https://git.example.test:8443/paper-lantern-demo/tea.pot.git'), { host: 'git.example.test:8443', owner: 'paper-lantern-demo', repo: 'tea.pot' });
  assert.deepEqual(of('git@git.example.test:paper-lantern-demo/teapot.git'), { host: 'git.example.test', owner: 'paper-lantern-demo', repo: 'teapot' });
  for (const url of [null, '', 'C:\\work\\repo', 'C:/work/repo', '../repo', 'file:///work/repo', 'work-alias:paper-lantern-demo/teapot', 'https://github.com/paper-lantern-demo', 'https://github.com/a/b/c', 'https://dev.azure.com/a/b', 'https://github.com/a/%zz', 'git@github.com:../teapot']) assert.equal(of(url), null, String(url));
});

test('Azure DevOps remotes', () => {
  const of = (url) => azureRepository(parseRemote(url));
  const main = { organization: 'copper-spoon-demo', project: 'Tea Shop', repository: 'tea pot' };
  for (const url of [
    'https://dev.azure.com/copper-spoon-demo/Tea%20Shop/_git/tea%20pot', 'https://copper-spoon-demo@dev.azure.com/copper-spoon-demo/Tea%20Shop/_git/tea%20pot', `https://${login(fakePat())}dev.azure.com/copper-spoon-demo/Tea%20Shop/_git/tea%20pot`,
    'https://dev.azure.com/copper-spoon-demo/Tea Shop/_git/tea pot', 'git@ssh.dev.azure.com:v3/copper-spoon-demo/Tea%20Shop/tea%20pot', 'ssh://git@ssh.dev.azure.com/v3/copper-spoon-demo/Tea%20Shop/tea%20pot',
    'copper-spoon-demo@vs-ssh.visualstudio.com:v3/copper-spoon-demo/Tea%20Shop/tea%20pot', 'https://copper-spoon-demo.visualstudio.com/Tea%20Shop/_git/tea%20pot',
    'https://copper-spoon-demo.visualstudio.com/DefaultCollection/Tea%20Shop/_git/tea%20pot', 'git@devops_alias:v3/copper-spoon-demo/Tea%20Shop/tea%20pot',
  ]) assert.deepEqual(of(url), main, url.replace(/:[^/]*@/, ':...@'));
  assert.deepEqual(of('https://dev.azure.com/copper-spoon-demo/_git/teapot'), { organization: 'copper-spoon-demo', project: 'teapot', repository: 'teapot' });
  assert.deepEqual(of('https://copper-spoon-demo.visualstudio.com/_git/teapot'), { organization: 'copper-spoon-demo', project: 'teapot', repository: 'teapot' });
  for (const url of [null, 'https://github.com/a/b', 'https://dev.azure.com/copper-spoon-demo', 'https://dev.azure.com.example.test/a/b/_git/c', 'git@git.example.test:v3/a/b/c', 'https://dev.azure.com/a/b/_git/c/d']) assert.equal(of(url), null, String(url));
});

test('each kind of remote leads to the right API address and token', async () => {
  const token = fakeToken(); const enterprise = fakeToken();
  const ask = async (config, url, env) => {
    const calls = [];
    const fetch = async (to, init) => { calls.push({ to, auth: init.headers.authorization }); return new Response('{}', { status: 401 }); };
    const provider = await createProvider(config, { env, git: remote(url), fetch });
    const checked = await provider.check();
    return { first: calls[0], calls, checked };
  };
  const gh = { provider: 'github', remote: 'origin' };
  let r = await ask(gh, 'git@github.com:paper-lantern-demo/teapot.git', { GH_TOKEN: token });
  assert.deepEqual(r.first, { to: `https://api.github.com${REPO}`, auth: `Bearer ${token}` });
  r = await ask(gh, 'https://tea.ghe.com/paper-lantern-demo/teapot', { GITHUB_TOKEN: token });
  assert.equal(r.first.to, `https://api.tea.ghe.com${REPO}`);
  r = await ask(gh, 'https://git.example.test/paper-lantern-demo/teapot', { GITHUB_TOKEN: token, GH_ENTERPRISE_TOKEN: enterprise });
  assert.equal(r.first, undefined, 'no token goes to a server that only the remote names');
  r = await ask(gh, 'https://git.example.test/paper-lantern-demo/teapot', { GITHUB_TOKEN: token, GH_ENTERPRISE_TOKEN: enterprise, GH_HOST: 'git.example.test' });
  assert.deepEqual(r.first, { to: `https://git.example.test/api/v3${REPO}`, auth: `Bearer ${enterprise}` });
  r = await ask(gh, 'https://git.example.test/paper-lantern-demo/teapot', { GITHUB_TOKEN: token, GH_HOST: 'git.example.test' });
  assert.equal(r.first.auth, `Bearer ${token}`);
  // A remote alone must not be able to collect the general token.
  r = await ask(gh, 'https://git.example.test/paper-lantern-demo/teapot', { GITHUB_TOKEN: token });
  assert.equal(r.calls.length, 0);
  assert.equal(r.checked.error.kind, 'auth');
  assert.match(r.checked.error.message, /GH_HOST/);
  r = await ask({ provider: 'azure-devops', remote: 'origin' }, 'https://copper-spoon-demo.visualstudio.com/Tea%20Shop/_git/tea%20pot', { SYSTEM_ACCESSTOKEN: token });
  assert.deepEqual(r.first, { to: `https://dev.azure.com${AZ_REPO}?api-version=7.1`, auth: `Bearer ${token}` });
});

test('command line sign-in: fixed arguments, no shell, failures stay quiet', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'devpilot-tools-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const windows = process.platform === 'win32';
  const bin = path.join(dir, 'wbin'); fs.mkdirSync(bin);
  for (const f of windows ? ['gh.exe', 'az.cmd'] : ['gh', 'az']) fs.writeFileSync(path.join(bin, f), '');
  if (windows) fs.writeFileSync(path.join(dir, 'python.exe'), '');
  const token = fakeToken(); const runs = []; const auth = [];
  const fetch = async (_, init) => { auth.push(init.headers.authorization); return new Response('{"full_name":"paper-lantern-demo/teapot","login":"author-one"}'); };
  const execFile = (file, args, options, done) => { runs.push({ file, args, shell: options.shell }); done(null, `${token}\n`); };
  const gh = { provider: 'github', github: { repository: 'paper-lantern-demo/teapot' } };
  const az = { provider: 'azure-devops', azure: { organization: 'o', project: 'p', repository: 'r' } };
  assert.equal((await (await createProvider(gh, { env: { PATH: bin }, fetch, execFile })).check()).ok, true);
  assert.equal((await (await createProvider(az, { env: { PATH: bin }, fetch, execFile })).check()).ok, true);
  assert.equal(runs.length, 2, 'the token is kept for later requests');
  assert.deepEqual(runs[0], { file: path.join(bin, windows ? 'gh.exe' : 'gh'), args: ['auth', 'token', '--hostname', 'github.com'], shell: false });
  assert.deepEqual(runs[1].args.slice(windows ? 2 : 0), ['account', 'get-access-token', '--resource', '499b84ac-1321-427f-aa17-267ca6975798', '--query', 'accessToken', '--output', 'tsv']);
  assert.equal(runs[1].shell, false);
  assert.ok(auth.every((a) => a === `Bearer ${token}`));

  const broken = (file, args, options, done) => done(new Error(`failed with ${token}`), token);
  const checked = await (await createProvider(gh, { env: { PATH: bin }, fetch, execFile: broken })).check();
  assert.equal(checked.error.kind, 'auth');
  assert.ok(!JSON.stringify(checked).includes(token));
  // A custom address never receives the stored sign-in.
  const custom = await (await createProvider(gh, { env: { PATH: bin }, fetch, execFile, baseUrl: 'https://api.example.test' })).check();
  assert.equal(custom.error.kind, 'auth');
  assert.equal(runs.length, 2);
});

test('GitHub check: headers, repository and login', async (t) => {
  const { provider, requests, token } = await github(t, (r) => (r.path === '/user' ? { body: { login: 'author-one' } } : { body: { full_name: 'paper-lantern-demo/teapot' } }));
  assert.equal(provider.name, 'github');
  assert.equal(provider.live, true);
  assert.deepEqual(await provider.check(), { ok: true, repository: 'paper-lantern-demo/teapot', login: 'author-one', error: null });
  assert.deepEqual(requests.map((r) => `${r.method} ${r.path}`), [`GET ${REPO}`, 'GET /user']);
  assert.equal(requests[0].headers.accept, 'application/vnd.github+json');
  assert.equal(requests[0].headers['x-github-api-version'], '2022-11-28');
  assert.equal(requests[0].headers.authorization, `Bearer ${token}`);
  assert.ok(requests[0].headers['user-agent']);
});

test('GitHub check: a token without a user is still fine', async (t) => {
  const { provider } = await github(t, (r) => (r.path === '/user' ? { status: 403, body: { message: 'Resource not accessible by integration' } } : { body: { full_name: 'paper-lantern-demo/teapot' } }));
  assert.deepEqual(await provider.check(), { ok: true, repository: 'paper-lantern-demo/teapot', login: null, error: null });
});

test('check never throws and reports what is wrong', async (t) => {
  const bad = await github(t, () => ({ status: 401, body: { message: 'Bad credentials' } }));
  const a = await bad.provider.check();
  assert.equal(a.ok, false);
  assert.equal(a.error.kind, 'auth');
  assert.equal(bad.requests.length, 1, 'bad credentials are not retried');
  const none = await github(t, () => ({}), { env: {} });
  assert.equal((await none.provider.check()).error.kind, 'auth');
  assert.equal(none.requests.length, 0);
  const missing = await azure(t, () => ({ status: 404, body: { message: 'TF401019: The Git repository does not exist.' } }));
  assert.equal((await missing.provider.check()).error.kind, 'not_found');
});

test('Azure DevOps check: Basic for a PAT, Bearer for a pipeline token', async (t) => {
  const answer = (r) => (r.path.endsWith('/connectionData') ? { body: { authenticatedUser: { providerDisplayName: 'Author One', properties: { Account: { $value: 'author.one@example.test' } } } } } : { body: { id: REPO_ID } });
  const pat = await azure(t, answer);
  assert.equal(pat.provider.name, 'azure-devops');
  assert.deepEqual(await pat.provider.check(), { ok: true, repository: 'copper-spoon-demo/Tea Shop/tea pot', login: 'author.one@example.test', error: null });
  assert.equal(pat.requests[0].path, AZ_REPO);
  assert.equal(pat.requests[0].query['api-version'], '7.1');
  assert.equal(Buffer.from(pat.requests[0].headers.authorization.replace('Basic ', ''), 'base64').toString(), `:${pat.token}`);
  const system = fakePat();
  const pipeline = await azure(t, answer, { env: { SYSTEM_ACCESSTOKEN: system } });
  await pipeline.provider.check();
  assert.equal(pipeline.requests[0].headers.authorization, `Bearer ${system}`);
});

test('Azure DevOps: a sign-in page means the credentials were not accepted', async (t) => {
  const page = await azure(t, () => ({ status: 203, headers: { 'content-type': 'text/html' }, body: '<html>Sign in</html>' }));
  await rejects(page.provider.getPullRequest(1), 'auth', page.token);
  await rejects(page.provider.createPullRequest({ source: 'a', target: 'b', title: 'x' }), 'auth', page.token);
  const moved = await azure(t, () => ({ status: 302, headers: { location: 'https://sign-in.example.test/_signin?x=1' } }));
  await rejects(moved.provider.getPullRequest(1), 'auth', moved.token);
  assert.equal(moved.requests.length, 1);
});

test('GitHub: every page of pull requests and reviews is read', async (t) => {
  const { provider, requests } = await github(t, (r) => {
    const page = Number(r.query.page ?? 1);
    const link = (n) => ({ link: `<http://${r.headers.host}${r.path}?page=${n}&per_page=100>; rel="next", <http://${r.headers.host}${r.path}?page=3>; rel="last"` });
    if (r.path === `${REPO}/pulls`) return { headers: page < 3 ? link(page + 1) : {}, body: [ghPr(page, { state: 'closed' }), ghPr(page + 10, { state: 'closed' })] };
    if (r.path === `${REPO}/pulls/7`) return { body: ghPr(7) };
    if (r.path.endsWith('/reviews')) return { headers: page < 2 ? link(2) : {}, body: [{ id: page, user: { id: 5 }, state: page === 1 ? 'APPROVED' : 'CHANGES_REQUESTED' }] };
    return ghDetail(ghPr(7))(r);
  });
  const all = await provider.findPullRequests({ state: 'all' });
  assert.deepEqual(all.map((p) => p.id), ['1', '11', '2', '12', '3', '13']);
  assert.deepEqual(requests[0].query, { state: 'all', per_page: '100' });
  assert.equal((await provider.getPullRequest('7')).review, 'changes_requested', 'the decision on page two counts');
});

test('Azure DevOps: every page of pull requests is read', async (t) => {
  const { provider, requests } = await azure(t, (r) => {
    const skip = Number(r.query.$skip);
    return { body: { value: Array.from({ length: skip < 200 ? 100 : 5 }, (_, i) => azPr(skip + i + 1, { status: 'abandoned' })) } };
  });
  const all = await provider.findPullRequests({ state: 'all' });
  assert.equal(all.length, 205);
  assert.equal(new Set(all.map((p) => p.id)).size, 205);
  assert.deepEqual(requests.map((r) => [r.query.$top, r.query.$skip]), [['100', '0'], ['100', '100'], ['100', '200']]);
  assert.equal(requests[0].query['searchCriteria.status'], 'all');
});

test('GitHub: branch names with special characters, and only our own branch', async (t) => {
  const source = 'fix/a&b #1 +c'; const target = 'release/1.0&x';
  const head = { ref: source, sha: 'a'.repeat(40), repo: { full_name: 'Paper-Lantern-Demo/teapot' } }; const base = { ref: target, sha: 'b'.repeat(40) };
  const { provider, requests } = await github(t, (r) => {
    if (r.path === `${REPO}/pulls`) return { body: [ghPr(1, { head, base }), ghPr(2, { head: { ...head, repo: { full_name: 'another-team/teapot' } }, base }), ghPr(3, { base })] };
    return ghDetail(ghPr(1, { head, base }))(r) ?? { body: [] };
  });
  assert.deepEqual((await provider.findPullRequests({ source, target, state: 'open' })).map((p) => [p.id, p.source, p.target]), [['1', source, target]]);
  assert.deepEqual(requests[0].query, { state: 'open', head: `paper-lantern-demo:${source}`, base: target, per_page: '100' });
  await provider.getPolicies(target);
  assert.ok(requests.some((r) => r.raw.startsWith(`${REPO}/rules/branches/release%2F1.0%26x?`)));
});

test('Azure DevOps: branch names with special characters, and forks are left out', async (t) => {
  const source = 'fix/a&b #1'; const refs = { sourceRefName: `refs/heads/${source}`, targetRefName: 'refs/heads/main' };
  const { provider, requests } = await azure(t, (r) => (r.path.endsWith('/evaluations') ? { body: { value: [] } } : { body: { value: [azPr(1, refs), azPr(2, { ...refs, forkSource: { name: 'x' } }), azPr(3)] } }));
  assert.deepEqual((await provider.findPullRequests({ source, target: 'main' })).map((p) => [p.id, p.source]), [['1', source]]);
  assert.equal(requests[0].query['searchCriteria.sourceRefName'], `refs/heads/${source}`);
  assert.equal(requests[0].query['searchCriteria.targetRefName'], 'refs/heads/main');
  assert.equal(requests[0].query['searchCriteria.status'], 'active');
  assert.equal(requests[1].query.artifactId, `vstfs:///CodeReview/CodeReviewId/${PROJECT_ID}/1`);
  assert.equal(requests[1].query['api-version'], '7.1-preview.1');
});

test('GitHub: an approved pull request is open until it is merged', async (t) => {
  const open = await github(t, ghDetail(ghPr(4, { mergeable: true, draft: true }), { reviews: [{ id: 1, user: { id: 5 }, state: 'APPROVED' }], runs: [{ status: 'completed', conclusion: 'success' }] }));
  assert.deepEqual(await open.provider.getPullRequest('4'), {
    id: '4', url: 'https://github.com/paper-lantern-demo/teapot/pull/4', title: 'Change 4', source: 'feature/a', target: 'main', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
    draft: true, state: 'open', review: 'approved', checks: 'passed', mergeable: true, mergeCommit: null, mergedAt: null, updatedAt: '2026-01-02T03:04:05Z',
  });
  const merged = await github(t, ghDetail(ghPr(4, { state: 'closed', merged: true, merged_at: '2026-01-03T00:00:00Z', mergeable: null })));
  const m = await merged.provider.getPullRequest(4);
  assert.deepEqual([m.state, m.mergeCommit, m.mergedAt, m.review], ['merged', 'c'.repeat(40), '2026-01-03T00:00:00Z', 'none']);
  const closed = await github(t, ghDetail(ghPr(4, { state: 'closed', merged: false }), { reviews: [{ id: 1, user: { id: 5 }, state: 'APPROVED' }] }));
  const c = await closed.provider.getPullRequest(4);
  assert.deepEqual([c.state, c.mergeCommit, c.mergedAt, c.review], ['closed', null, null, 'approved']);
});

test('Azure DevOps: an approved pull request is open until it is completed', async (t) => {
  const reviewers = [{ id: 'r1', vote: 10 }];
  const get = async (over, evaluations) => (await azure(t, azDetail(azPr(4, over), evaluations))).provider.getPullRequest(4);
  const open = await get({ reviewers, isDraft: true }, [{ status: 'approved', configuration: policy({ buildDefinitionId: 5 }) }]);
  assert.deepEqual({ ...open, url: new URL(open.url).pathname }, {
    id: '4', url: '/copper-spoon-demo/Tea%20Shop/_git/tea%20pot/pullrequest/4', title: 'Change 4', source: 'feature/a', target: 'main', headSha: 'a'.repeat(40), baseSha: 'b'.repeat(40),
    draft: true, state: 'open', review: 'approved', checks: 'passed', mergeable: true, mergeCommit: null, mergedAt: null, updatedAt: '2026-01-02T03:04:05Z',
  });
  const merged = await get({ reviewers, status: 'completed', closedDate: '2026-01-03T00:00:00Z' });
  assert.deepEqual([merged.state, merged.mergeCommit, merged.mergedAt, merged.mergeable], ['merged', 'c'.repeat(40), '2026-01-03T00:00:00Z', null]);
  const abandoned = await get({ reviewers, status: 'abandoned', closedDate: '2026-01-03T00:00:00Z' });
  assert.deepEqual([abandoned.state, abandoned.mergeCommit, abandoned.mergedAt, abandoned.review], ['closed', null, null, 'approved']);
  for (const [mergeStatus, mergeable] of [['conflicts', false], ['failure', false], ['rejectedByPolicy', false], ['queued', null], ['notSet', null]]) assert.equal((await get({ mergeStatus })).mergeable, mergeable, mergeStatus);
});

test('GitHub review states', () => {
  const r = (user, state) => ({ id: Math.random(), user: user && { id: user }, state });
  const is = (expected, reviews, options) => assert.equal(reviewState(reviews, options), expected);
  is('none', []);
  is('none', [r(5, 'PENDING')]);
  is('none', [r(1, 'COMMENTED')], { author: 1 });
  is('pending', [], { requested: 1 });
  is('pending', [r(5, 'COMMENTED')]);
  is('approved', [r(5, 'APPROVED'), r(5, 'COMMENTED')]);
  is('changes_requested', [r(5, 'CHANGES_REQUESTED'), r(5, 'COMMENTED')]);
  is('changes_requested', [r(5, 'CHANGES_REQUESTED'), r(6, 'APPROVED')]);
  is('approved', [r(5, 'CHANGES_REQUESTED'), r(5, 'APPROVED')]);
  is('changes_requested', [r(5, 'APPROVED'), r(5, 'CHANGES_REQUESTED')]);
  is('pending', [r(5, 'DISMISSED')]);
  is('pending', [r(5, 'APPROVED'), r(5, 'DISMISSED')]);
  is('approved', [r(5, 'DISMISSED'), r(6, 'APPROVED')]);
  is('approved', [r(null, 'APPROVED')]);
});

test('GitHub check states', () => {
  const run = (status, conclusion = null) => ({ status, conclusion });
  const no = { state: 'pending', total_count: 0 }; const combined = (state) => ({ state, total_count: 1 });
  const is = (expected, runs, status = no) => assert.equal(checkState(runs, status), expected, JSON.stringify([runs, status]));
  is('none', []);
  for (const s of ['queued', 'in_progress', 'waiting', 'requested', 'pending']) is('pending', [run(s), run('completed', 'success')]);
  for (const c of ['success', 'neutral', 'skipped']) is('passed', [run('completed', c)]);
  for (const c of ['failure', 'timed_out', 'cancelled', 'action_required', 'stale']) is('failed', [run('completed', c), run('queued')]);
  is('unknown', [run('completed', 'something_new')]);
  is('passed', [], combined('success'));
  is('pending', [run('completed', 'success')], combined('pending'));
  is('failed', [run('completed', 'success')], combined('failure'));
  is('unknown', null, combined('success'));
  is('failed', null, combined('failure'));
  is('unknown', [run('completed', 'success')], null);
});

test('Azure DevOps votes, checks and states', () => {
  const vote = (v, over = {}) => ({ vote: v, ...over });
  const approvers = (status, over) => [{ status, configuration: policy({ minimumApproverCount: 2 }, over) }];
  assert.equal(voteState([]), 'none');
  assert.equal(voteState(undefined), 'none');
  assert.equal(voteState([vote(0)]), 'pending');
  assert.equal(voteState([vote(10)]), 'approved');
  assert.equal(voteState([vote(5), vote(0)]), 'approved');
  assert.equal(voteState([vote(10), vote(0, { isRequired: true })]), 'pending');
  assert.equal(voteState([vote(10), vote(-5)]), 'changes_requested');
  assert.equal(voteState([vote(10), vote(-10)]), 'changes_requested');
  assert.equal(voteState([vote(10), vote(0, { isRequired: true, hasDeclined: true })]), 'approved');
  assert.equal(voteState([vote(10)], approvers('queued')), 'pending', 'one approval of two');
  assert.equal(voteState([vote(10)], approvers('queued', { isBlocking: false })), 'approved');
  assert.equal(voteState([vote(10)], approvers('approved')), 'approved');
  assert.equal(voteState([], approvers('queued')), 'pending');
  assert.equal(voteState([vote(10, { id: 'me' })], undefined, 'me'), 'none', 'the author approving their own pull request is no review');
  assert.equal(voteState([vote(10, { id: 'me' }), vote(10, { id: 'other' })], undefined, 'me'), 'approved');

  const build = (status, over) => ({ status, configuration: policy({ buildDefinitionId: 5 }, over) });
  const external = (status, over) => ({ status, configuration: policy({ statusName: 'scan', statusGenre: 'security' }, over) });
  assert.equal(evaluationState(null), 'unknown');
  assert.equal(evaluationState([]), 'none');
  assert.equal(evaluationState(approvers('queued')), 'none', 'reviews are not checks');
  assert.equal(evaluationState([build('approved'), external('approved')]), 'passed');
  for (const s of ['queued', 'running']) assert.equal(evaluationState([build('approved'), external(s)]), 'pending');
  for (const s of ['rejected', 'broken']) assert.equal(evaluationState([build(s), external('running')]), 'failed');
  assert.equal(evaluationState([build('notApplicable')]), 'none');
  assert.equal(evaluationState([build('queued', { isBlocking: false })]), 'none');
  assert.equal(evaluationState([build('something_new')]), 'unknown');
  assert.equal(evaluationState([build('rejected', { isEnabled: false })]), 'none');

  assert.equal(azureState({ status: 'active', mergeStatus: 'succeeded' }), 'open');
  assert.equal(azureState({ status: 'abandoned', mergeStatus: 'succeeded' }), 'closed');
  assert.equal(azureState({ status: 'completed', mergeStatus: 'succeeded' }), 'merged');
  assert.equal(azureState({ status: 'completed', mergeStatus: 'queued' }), 'open');
  for (const mergeStatus of ['conflicts', 'failure', 'rejectedByPolicy', 'notSet', undefined]) assert.equal(azureState({ status: 'completed', mergeStatus }), 'closed');
});

test('hidden reviews, checks and evaluations are "unknown"', async (t) => {
  const gh = await github(t, (r) => (r.path === `${REPO}/pulls/4` ? { body: ghPr(4) } : { status: 403, body: { message: 'Resource not accessible by personal access token' } }));
  const a = await gh.provider.getPullRequest(4);
  assert.deepEqual([a.state, a.review, a.checks], ['open', 'unknown', 'unknown']);
  const az = await azure(t, (r) => (r.path.endsWith('/evaluations') ? { status: 403, body: { message: 'No access' } } : { body: azPr(4) }));
  assert.equal((await az.provider.getPullRequest(4)).checks, 'unknown');
});

test('reads wait for a rate limit and then succeed', async (t) => {
  const limited = (first, status = 403) => (r, n) => (n === 1 ? { status, headers: first, body: { message: 'API rate limit exceeded' } } : r.path === '/user' ? { body: { login: 'author-one' } } : { body: { full_name: 'paper-lantern-demo/teapot' } });
  const after = await github(t, limited({ 'retry-after': '7' }, 429));
  assert.equal((await after.provider.check()).ok, true);
  assert.deepEqual(after.waits, [7000]);
  const at = 1_800_000_000_000;
  const reset = await github(t, limited({ 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(at / 1000 + 20) }), { now: () => at });
  assert.equal((await reset.provider.check()).ok, true);
  assert.deepEqual(reset.waits, [21_000]);
  const date = await github(t, limited({ 'retry-after': new Date(at + 5000).toUTCString() }), { now: () => at });
  assert.equal((await date.provider.check()).ok, true);
  assert.deepEqual(date.waits, [5000]);
  // Secondary limit without any header: the documentation asks for at least a minute.
  const secondary = await github(t, (r, n) => (n === 1 ? { status: 403, body: { message: 'You have exceeded a secondary rate limit.' } } : { body: { full_name: 'x', login: 'y' } }));
  assert.equal((await secondary.provider.check()).ok, true);
  assert.deepEqual(secondary.waits, [60_000]);
});

test('a rate limit longer than the wait budget is reported at once', async (t) => {
  const at = 1_800_000_000_000;
  const { provider, requests, waits, token } = await github(t, () => ({ status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(at / 1000 + 3000) }, body: { message: 'API rate limit exceeded' } }), { now: () => at });
  const e = await rejects(provider.getPullRequest(1), 'rate_limited', token);
  assert.equal(e.retryAfterMs, 3_001_000);
  assert.equal(e.status, 403);
  assert.equal(requests.length, 1);
  assert.deepEqual(waits, []);
});

test('Azure DevOps: Retry-After on a successful answer delays the next request', async (t) => {
  const { provider, waits } = await azure(t, (r, n) => ({ headers: n === 1 ? { 'retry-after': '3' } : {}, ...azDetail(azPr(4))(r) }), { now: () => 1_800_000_000_000 });
  await provider.getPullRequest(4);
  assert.deepEqual(waits, [3000]);
});

test('reads stop after a fixed number of tries with growing waits', async (t) => {
  const failing = await github(t, () => ({ status: 502, body: '<html>bad gateway</html>' }));
  const e = await rejects(failing.provider.getPullRequest(1), 'server', failing.token);
  assert.equal(e.status, 502);
  assert.ok(!e.message.includes('<html'));
  assert.equal(failing.requests.length, 4);
  assert.equal(failing.waits.length, 3);
  failing.waits.forEach((ms, i) => assert.ok(ms >= 250 * 2 ** i && ms <= 500 * 2 ** i, `wait ${i} was ${ms}`));
  const dropping = await azure(t, () => 'drop');
  await rejects(dropping.provider.getPullRequest(1), 'network', dropping.token);
  assert.equal(dropping.requests.length, 4);
  const hanging = await github(t, (r, n) => (n === 1 ? 'hang' : ghDetail(ghPr(1))(r)), { timeoutMs: 150 });
  assert.equal((await hanging.provider.getPullRequest(1)).id, '1', 'a timeout is retried');
});

const request = { source: 'feature/a&b', target: 'main', title: 'Add a lid', body: 'Keeps the tea warm.', draft: true };

test('GitHub create: one POST with the right body, and no reads after it', async (t) => {
  const { provider, requests } = await github(t, () => ({ status: 201, body: ghPr(9, { title: 'Add a lid', draft: true, requested_teams: [{ id: 3 }] }) }));
  const pr = await provider.createPullRequest(request);
  assert.deepEqual([pr.id, pr.state, pr.review, pr.checks, pr.draft, pr.mergeCommit], ['9', 'open', 'pending', 'unknown', true, null]);
  assert.deepEqual(requests.map((r) => [r.method, r.path, r.body]), [['POST', `${REPO}/pulls`, { title: 'Add a lid', head: 'feature/a&b', base: 'main', body: 'Keeps the tea warm.', draft: true }]]);
  assert.match(requests[0].headers['content-type'], /application\/json/);
});

test('Azure DevOps create: one POST with the right body', async (t) => {
  const { provider, requests } = await azure(t, () => ({ status: 201, body: azPr(9, { mergeStatus: 'queued' }) }));
  const pr = await provider.createPullRequest(request);
  assert.deepEqual([pr.id, pr.state, pr.review, pr.checks, pr.mergeable], ['9', 'open', 'none', 'unknown', null]);
  assert.deepEqual(requests.map((r) => [r.method, r.path, r.query, r.body]), [['POST', `${AZ_REPO}/pullrequests`, { 'api-version': '7.1' }, { sourceRefName: 'refs/heads/feature/a&b', targetRefName: 'refs/heads/main', title: 'Add a lid', description: 'Keeps the tea warm.', isDraft: true }]]);
});

test('description update: one PATCH of the title and description only, on GitHub and Azure DevOps', async (t) => {
  const gh = await github(t, () => ({ body: ghPr(9, { title: 'Add a lid and 1 more' }) }));
  const a = await gh.provider.updatePullRequest('9', { title: 'Add a lid and 1 more', body: 'Two tasks.' });
  assert.deepEqual([a.id, a.title, a.state], ['9', 'Add a lid and 1 more', 'open']);
  assert.deepEqual(gh.requests.map((r) => [r.method, r.path, r.body]), [['PATCH', `${REPO}/pulls/9`, { title: 'Add a lid and 1 more', body: 'Two tasks.' }]]);
  const az = await azure(t, () => ({ body: azPr(9) }));
  const b = await az.provider.updatePullRequest('9', { title: 'Add a lid and 1 more', body: 'x'.repeat(5000) });
  assert.equal(b.id, '9'); assert.deepEqual(az.requests.map((r) => [r.method, r.path, r.query]), [['PATCH', `${AZ_REPO}/pullrequests/9`, { 'api-version': '7.1' }]]);
  assert.deepEqual(Object.keys(az.requests[0].body).sort(), ['description', 'title']); assert.ok(az.requests[0].body.description.length <= 4000);
  // A lost answer is not sent again.
  const lost = await github(t, () => 'drop'); await rejects(lost.provider.updatePullRequest('9', { title: 'x', body: '' }), 'uncertain', lost.token); assert.equal(lost.requests.length, 1);
});

test('create: a lost answer is "uncertain" and exactly one POST is sent', async (t) => {
  for (const make of [github, azure]) {
    for (const [name, answer] of [['dropped', 'drop'], ['timeout', 'hang'], ['server error', { status: 503, body: { message: 'Unavailable' } }], ['unreadable', { status: 201, body: 'not json' }], ['incomplete', { status: 201, body: {} }]]) {
      const { provider, requests, waits, token } = await make(t, () => answer, { timeoutMs: name === 'timeout' ? 150 : 5000 });
      const e = await rejects(provider.createPullRequest(request), 'uncertain', token);
      assert.match(e.message, /look for the pull request/i, name);
      assert.deepEqual(requests.map((r) => r.method), ['POST'], `${make.name}: ${name}`);
      assert.deepEqual(waits, []);
    }
  }
});

test('create: when the server cannot be reached nothing was sent', async () => {
  const closed = http.createServer(); await new Promise((r) => { closed.listen(0, '127.0.0.1', r); });
  const { port } = closed.address(); await new Promise((r) => { closed.close(r); });
  const token = fakeToken();
  const provider = await createProvider({ provider: 'github', github: { repository: 'paper-lantern-demo/teapot' } }, { env: { GITHUB_TOKEN: token }, baseUrl: `http://127.0.0.1:${port}` });
  await rejects(provider.createPullRequest(request), 'network', token);
});

test('create: duplicates, limits and refusals are told apart and never retried', async (t) => {
  const cases = [
    [github, 'conflict', { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'A pull request already exists for paper-lantern-demo:feature/a&b.' }] } }],
    [github, 'validation', { status: 422, body: { message: 'Validation Failed', errors: [{ resource: 'PullRequest', code: 'custom', message: 'No commits between main and feature/a&b' }] } }],
    [github, 'rate_limited', { status: 403, headers: { 'retry-after': '9' }, body: { message: 'You have exceeded a secondary rate limit' } }],
    [github, 'forbidden', { status: 403, body: { message: 'Resource not accessible by integration' } }],
    [github, 'auth', { status: 401, body: { message: 'Bad credentials' } }],
    [github, 'not_found', { status: 307, headers: { location: '/repositories/1/pulls' } }],
    [azure, 'conflict', { status: 409, body: { message: 'TF401179: An active pull request for the source and target branch already exists.' } }],
    [azure, 'validation', { status: 400, body: { message: 'TF401398: The source or target branch does not exist.' } }],
    [azure, 'rate_limited', { status: 429, headers: { 'retry-after': '9' }, body: { message: 'TF400733: The request has been canceled.' } }],
  ];
  for (const [make, kind, answer] of cases) {
    const { provider, requests, waits, token } = await make(t, () => answer);
    const e = await rejects(provider.createPullRequest(request), kind, token);
    assert.equal(e.status, answer.status);
    if (kind === 'rate_limited') assert.equal(e.retryAfterMs, 9000);
    if (kind === 'validation') assert.match(e.message, /No commits between|TF401398/);
    assert.equal(requests.length, 1);
    assert.deepEqual(waits, []);
  }
});

test('bad input is refused before any request', async (t) => {
  const { provider, requests } = await github(t, () => ({}));
  for (const id of ['../../user', '1/merge', '', '0', null]) await rejects(provider.getPullRequest(id), 'validation');
  await rejects(provider.createPullRequest({ source: 'a', target: '', title: 'x' }), 'validation');
  assert.equal(requests.length, 0);
});

test('redirects and page links to another address are refused', async (t) => {
  for (const make of [github, azure]) {
    const other = await serve(t, () => ({ body: ghPr(1) }));
    const moved = await make(t, () => ({ status: 302, headers: { location: `${other.url}/elsewhere` } }));
    await rejects(moved.provider.getPullRequest(1), 'forbidden', moved.token);
    await rejects(moved.provider.createPullRequest(request), 'forbidden', moved.token);
    assert.equal(moved.requests.length, 2);
    assert.equal(other.requests.length, 0, 'nothing may reach the other address');
  }
  const other = await serve(t, () => ({ body: [] }));
  const linked = await github(t, () => ({ headers: { link: `<${other.url}/repos?page=2>; rel="next"` }, body: [] }));
  await rejects(linked.provider.findPullRequests({}), 'forbidden', linked.token);
  assert.equal(other.requests.length, 0);
});

test('a read follows a redirect on the same address, but not forever', async (t) => {
  const { provider } = await github(t, (r) => (r.path === REPO ? { status: 301, headers: { location: '/repositories/1' } } : { body: { full_name: 'paper-lantern-demo/kettle', login: 'author-one' } }));
  assert.equal((await provider.check()).repository, 'paper-lantern-demo/kettle');
  const loop = await github(t, () => ({ status: 302, headers: { location: '/again' } }));
  assert.equal((await loop.provider.check()).error.kind, 'validation');
  assert.equal(loop.requests.length, 4);
});

test('tokens never appear in errors, even when the server repeats them', async (t) => {
  for (const make of [github, azure]) {
    // The server answers with the header it received, which is the worst case.
    const echo = (r) => ({ status: 400, body: { message: `Bad request with ${r.headers.authorization} and ${Buffer.from(r.headers.authorization.split(' ')[1], 'base64').toString()} ${'long '.repeat(500)}` } });
    const { provider, token } = await make(t, echo);
    const e = await rejects(provider.getPullRequest(1), 'validation', token);
    assert.ok(e.message.length < 500, 'server text is shortened');
    const checked = JSON.stringify(await provider.check());
    assert.ok(!checked.includes(token) && !checked.includes(Buffer.from(`:${token}`).toString('base64')));
  }
  const broken = `${fakeToken()}\nx-extra: 1`;
  const bad = await github(t, () => ({}), { env: { GITHUB_TOKEN: broken } });
  await rejects(bad.provider.getPullRequest(1), 'auth', broken, broken.split('\n')[0]);
  assert.equal(bad.requests.length, 0);
  const titled = await github(t, ghDetail(ghPr(1)));
  const leaking = await github(t, ghDetail(ghPr(1, { title: `Use ${titled.token}` })));
  assert.ok(!JSON.stringify(await leaking.provider.getPullRequest(1)).includes(titled.token));
});

test('GitHub policies: rulesets and branch protection are combined', async (t) => {
  const { provider } = await github(t, (r) => {
    if (r.path.includes('/rules/branches/')) return { body: [
      { type: 'pull_request', parameters: { required_approving_review_count: 1, require_code_owner_review: true, require_last_push_approval: false } },
      { type: 'required_status_checks', parameters: { required_status_checks: [{ context: 'build' }, { context: 'lint' }] } }, { type: 'required_linear_history' },
    ] };
    if (r.path.endsWith('/protection')) return { body: { required_status_checks: { contexts: ['build'], checks: [{ context: 'build', app_id: 1 }, { context: 'e2e', app_id: null }] }, required_pull_request_reviews: { required_approving_review_count: 2, require_code_owner_reviews: false } } };
    return { body: { name: 'main', protected: true } };
  });
  const p = await provider.getPolicies('main');
  assert.deepEqual({ ...p, notes: p.notes.length }, { known: true, requiresReview: true, requiredReviewers: 2, requiredChecks: ['build', 'lint', 'e2e'], notes: 2 });
  assert.match(p.notes.join(' '), /code owner.*required_linear_history/i);
});

test('GitHub policies: an unprotected branch is known, hidden rules are not', async (t) => {
  const free = await github(t, (r) => (r.path.includes('/rules/') ? { body: [] } : { body: { protected: false } }));
  assert.deepEqual(await free.provider.getPolicies('main'), { known: true, requiresReview: false, requiredReviewers: 0, requiredChecks: [], notes: [] });
  assert.equal(free.requests.length, 2);
  const rulesetOnly = await github(t, (r) => (r.path.includes('/rules/') ? { body: [] } : r.path.endsWith('/protection') ? { status: 404, body: { message: 'Branch not protected' } } : { body: { protected: true } }));
  assert.equal((await rulesetOnly.provider.getPolicies('main')).known, true);
  for (const [status, message] of [[403, 'Resource not accessible by integration'], [404, 'Not Found']]) {
    const hidden = await github(t, (r) => (r.path.includes('/rules/') ? { body: [] } : r.path.endsWith('/protection') ? { status, body: { message } } : { body: { protected: true } }));
    const p = await hidden.provider.getPolicies('main');
    assert.deepEqual([p.known, p.requiresReview, p.requiredReviewers, p.requiredChecks], [false, null, null, []]);
    assert.equal(p.notes.length, 1);
  }
  const partly = await github(t, (r) => (r.path.includes('/rules/') ? { body: [{ type: 'pull_request', parameters: { required_approving_review_count: 1 } }] } : r.path.endsWith('/protection') ? { status: 403, body: {} } : { body: { protected: true } }));
  const p = await partly.provider.getPolicies('main');
  assert.deepEqual([p.known, p.requiresReview, p.requiredReviewers], [false, true, 1], 'what was seen is still reported');
  const denied = await github(t, () => ({ status: 401, body: { message: 'Bad credentials' } }));
  await rejects(denied.provider.getPolicies('main'), 'auth', denied.token);
});

test('Azure DevOps policies: every page, and only active required policies', async (t) => {
  const pages = [
    [policy({ minimumApproverCount: 2 }), policy({ buildDefinitionId: 5, displayName: 'PR build' }), policy({ minimumApproverCount: 9 }, { isBlocking: false }), policy({ buildDefinitionId: 6 }, { isEnabled: false }), policy({ buildDefinitionId: 7 }, { isDeleted: true })],
    [policy({ buildDefinitionId: 8 }), policy({ statusName: 'scan', statusGenre: 'security' }), policy({ requiredReviewerIds: ['x'], filenamePatterns: ['/docs/*'] }), policy({}, { type: { displayName: 'Comment requirements' } })],
  ];
  const { provider, requests } = await azure(t, (r) => {
    if (!r.path.endsWith('/policy/configurations')) return { body: { id: REPO_ID } };
    return r.query.continuationToken ? { body: { value: pages[1] } } : { headers: { 'x-ms-continuationtoken': '42' }, body: { value: pages[0] } };
  });
  const p = await provider.getPolicies('release/a&b');
  assert.deepEqual([p.known, p.requiresReview, p.requiredReviewers, p.requiredChecks], [true, true, 2, ['PR build', 'Build 8', 'security/scan']]);
  assert.match(p.notes.join(' '), /some files only.*Comment requirements/);
  assert.equal(requests[1].path, `${AZ}/git/policy/configurations`);
  assert.deepEqual([requests[1].query.repositoryId, requests[1].query.refName, requests[1].query['api-version']], [REPO_ID, 'refs/heads/release/a&b', '7.1']);
  assert.equal(requests[2].query.continuationToken, '42');
});

test('Azure DevOps policies: none is known, hidden is not', async (t) => {
  const none = await azure(t, (r) => ({ body: r.path.endsWith('/configurations') ? { value: [] } : { id: REPO_ID } }));
  assert.deepEqual(await none.provider.getPolicies('main'), { known: true, requiresReview: false, requiredReviewers: 0, requiredChecks: [], notes: [] });
  const hidden = await azure(t, (r) => (r.path.endsWith('/configurations') ? { status: 403, body: { message: 'No access' } } : { body: { id: REPO_ID } }));
  const p = await hidden.provider.getPolicies('main');
  assert.deepEqual([p.known, p.requiresReview, p.requiredReviewers, p.requiredChecks, p.notes.length], [false, null, null, [], 1]);
});
