// A stand-in for a source host, for demonstrations and tests. Pull requests live in a local JSON file. Nothing is sent
// anywhere. People "approve" and "merge" through the functions at the end, never through the delivery engine.
import path from 'node:path';
import { fail, nowIso, readJson, writeJson } from '../lib/util.mjs';
import { withLock } from '../lib/store.mjs';

const storeFile = (config, root) => path.resolve(root, config.simulatedStore || '.devpilot/simulated-host.json');
const change = (file, fn) => withLock(`${file}.lock`, () => { const v = readJson(file, { next: 1, prs: {} }); const r = fn(v); writeJson(file, v); return r; });

export function createSimulated(config, { git, root = git.cwd } = {}) {
  const file = storeFile(config, root); const live = (p) => (p.state === 'open' ? { ...p, headSha: git.remoteHead(config.remote, p.source).sha ?? p.headSha } : p);
  return {
    name: 'simulated', live: false,
    async check() { return { ok: true, repository: 'simulated', login: 'simulated', error: null }; },
    async findPullRequests({ source, target, state = 'open' }) { return Object.values(readJson(file, { prs: {} }).prs).filter((p) => p.source === source && p.target === target && (state === 'all' || p.state === 'open')).map(live); },
    async getPullRequest(id) { const p = readJson(file, { prs: {} }).prs[id]; if (!p) fail('PROVIDER', `Pull request ${id} does not exist.`); return live(p); },
    async createPullRequest({ source, target, title, body, draft }) {
      const head = git.remoteHead(config.remote, source); if (!head.sha) fail('PROVIDER', `Branch ${source} does not exist on the remote.`);
      return change(file, (v) => {
        if (Object.values(v.prs).some((p) => p.state === 'open' && p.source === source && p.target === target)) { const e = new Error('A pull request already exists.'); throw Object.assign(e, { name: 'DevPilotError', code: 'PROVIDER', kind: 'conflict' }); }
        const id = String(v.next++);
        return (v.prs[id] = { id, url: `simulated://pull-request/${id}`, title, body, source, target, headSha: head.sha, baseSha: git.remoteHead(config.remote, target).sha, draft: !!draft, state: 'open', review: 'pending', checks: 'none', mergeable: true, mergeCommit: null, mergedAt: null, updatedAt: nowIso() });
      });
    },
    /** A new title and description of an open pull request. Nothing else of it changes. */
    async updatePullRequest(id, { title, body }) {
      return change(file, (v) => { const p = v.prs[id]; if (!p) fail('PROVIDER', `Pull request ${id} does not exist.`); if (p.state !== 'open') fail('PROVIDER', 'The pull request is not open.'); Object.assign(p, { ...(title ? { title } : {}), ...(typeof body === 'string' ? { body } : {}), updatedAt: nowIso() }); return { ...p }; });
    },
    async getPolicies() { return { known: true, requiresReview: true, requiredReviewers: 1, requiredChecks: readJson(file, {}).requiredChecks ?? [], notes: ['Simulated'] }; },
    /** The check runs people reported for a commit with simulatedPeople.checkRuns. Null when none were reported. */
    async getCheckRuns(sha) { return readJson(file, {}).runs?.[sha] ?? null; },
  };
}

/** What people do on a real host. `how`: merge, squash or rebase. */
export const simulatedPeople = (config, { git, root = git.cwd }) => {
  const file = storeFile(config, root); const edit = (id, fn) => change(file, (v) => { if (!v.prs[id]) fail('PROVIDER', `Pull request ${id} does not exist.`); fn(v.prs[id]); v.prs[id].updatedAt = nowIso(); return v.prs[id]; });
  return {
    list: () => Object.values(readJson(file, { prs: {} }).prs),
    review: (id, review) => edit(id, (p) => { p.review = review; }), checks: (id, checks) => edit(id, (p) => { p.checks = checks; }), close: (id) => edit(id, (p) => { p.state = 'closed'; }),
    // A CI run on the host: its check runs for one commit replace the ones reported before. requireChecks names the required ones.
    checkRuns: (sha, runs) => change(file, (v) => { (v.runs ??= {})[sha] = runs.map((r, i) => ({ id: String(r.id ?? `${sha.slice(0, 7)}-${i + 1}`), status: 'completed', text: '', url: null, ...r })); return v.runs[sha]; }),
    requireChecks: (names) => change(file, (v) => { v.requiredChecks = [...names]; return v.requiredChecks; }),
    merge(id, how = 'merge') {
      return edit(id, (p) => {
        if (p.state !== 'open') fail('PROVIDER', 'The pull request is not open.');
        const get = (b) => { git.run(['fetch', '--quiet', config.remote, `refs/heads/${b}`]); return git.resolve('FETCH_HEAD'); };
        const base = get(p.target); const head = get(p.source); const m = git.mergeTrees(git.mergeBase(base, head), base, head);
        if (!m.clean) fail('PROVIDER', 'The pull request has conflicts.');
        const who = { GIT_AUTHOR_NAME: 'Sample Reviewer', GIT_AUTHOR_EMAIL: 'reviewer@example.invalid', GIT_COMMITTER_NAME: 'Sample Host', GIT_COMMITTER_EMAIL: 'host@example.invalid' }; let sha;
        if (how === 'rebase') { sha = base; for (const c of git.lines(['rev-list', '--reverse', `${base}..${head}`])) { const t = git.mergeTrees(git.resolve(`${c}^1`), sha, c); sha = git.commitTree(t.tree, [sha], git.text(['show', '-s', '--format=%B', c]), who); } } else sha = git.commitTree(m.tree, how === 'squash' ? [base] : [base, head], `${p.title} (#${p.id})\n`, who);
        git.run(['push', '--quiet', config.remote, `${sha}:refs/heads/${p.target}`]);
        Object.assign(p, { state: 'merged', mergeCommit: sha, mergedAt: nowIso(), headSha: head });
      });
    },
  };
};
