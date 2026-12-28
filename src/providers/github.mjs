// GitHub pull requests over the REST API. Works with github.com, GHE.com and GitHub Enterprise Server.
import { fail, uniq } from '../lib/util.mjs';
import { MAX_PAGES, PAGE_SIZE, ProviderError, createClient, fromEnv, isHidden, parseBaseUrl, policyResult, pullId, remoteOf, requireText, seg, toolToken } from './http.mjs';

// Not the newest version: 2026-03-10 removes merge_commit_sha from pull requests. This one is supported until March 2028.
const API_VERSION = '2022-11-28';
const PASSED = new Set(['success', 'neutral', 'skipped']);
const FAILED = new Set(['failure', 'timed_out', 'cancelled', 'action_required', 'stale']);

const validName = (owner, repo) => /^[A-Za-z0-9][\w-]*$/.test(owner ?? '') && /^[\w.-]+$/.test(repo ?? '') && !/^\.{1,2}$/.test(repo);

/** { host, owner, repo } from a parsed remote, or null when it is not a GitHub address. */
export function githubRepository(remote) {
  // A host without a dot is an alias from the user's ssh settings, so the real host is not known.
  if (!remote?.hostname.includes('.') || remote.parts.length !== 2) return null;
  if (/(^|\.)(dev\.azure\.com|visualstudio\.com)$/.test(remote.hostname)) return null;
  const owner = remote.parts[0];
  const repo = remote.parts[1].replace(/\.git$/i, '');
  if (!validName(owner, repo)) return null;
  const host = ['www.github.com', 'ssh.github.com'].includes(remote.hostname) ? 'github.com' : remote.host;
  return { host, owner, repo };
}

function locate(config, git) {
  const found = githubRepository(remoteOf(git, config.remote));
  const named = config.github?.repository?.trim();
  if (!named) return found ?? fail('NO_PROVIDER', 'Could not tell the GitHub repository from the Git remote. Set delivery.github.repository to "owner/name".');
  const [owner, repo, ...more] = named.split('/');
  if (more.length || !validName(owner, repo)) fail('NO_PROVIDER', 'delivery.github.repository must look like "owner/name".');
  return { host: found?.host ?? 'github.com', owner, repo };
}

const isCloud = (host) => host === 'github.com' || host.endsWith('.ghe.com');
const apiFor = (host) => (isCloud(host) ? `https://api.${host}` : `https://${host}/api/v3`);

function credentialFor({ host, baseUrl, env, execFile }) {
  let server = null;
  try { server = new URL(env.GITHUB_SERVER_URL).host; } catch { /* not set */ }
  // A remote can name any host. A token goes to an Enterprise host only when the user named that host too.
  const trusted = Boolean(baseUrl) || isCloud(host) || env.GH_HOST === host || server === host;
  const names = [...(trusted && !baseUrl && !isCloud(host) ? ['GH_ENTERPRISE_TOKEN', 'GITHUB_ENTERPRISE_TOKEN'] : []), ...(trusted ? ['GITHUB_TOKEN', 'GH_TOKEN'] : [])];
  let cached = null;
  return {
    missing: trusted
      ? 'No GitHub credentials found. Set GITHUB_TOKEN or GH_TOKEN, or sign in with "gh auth login".'
      : `No credentials may be sent to ${host} yet. Set GH_HOST to ${host} to confirm that it is your GitHub server, and set GH_ENTERPRISE_TOKEN.`,
    async credential() {
      // With an explicit address the stored sign-in is not used, because it belongs to another host.
      cached ??= fromEnv(env, names) ?? (baseUrl ? null : await toolToken('gh', ['auth', 'token', '--hostname', host], { env, execFile }));
      return cached && { token: cached, scheme: 'Bearer' };
    },
  };
}

/** The latest decision of each reviewer counts. A comment never changes it, and a dismissed review leaves no decision. */
export function reviewState(reviews, { author = null, requested = 0 } = {}) {
  const latest = new Map();
  let seen = requested > 0;
  for (const r of reviews) {
    const state = String(r.state).toUpperCase();
    // GitHub also records the author's own replies as reviews.
    if (state === 'PENDING' || (author !== null && r.user?.id === author)) continue;
    seen = true;
    if (state !== 'COMMENTED') latest.set(r.user?.id ?? `review-${r.id}`, state);
  }
  const states = [...latest.values()];
  if (states.includes('CHANGES_REQUESTED')) return 'changes_requested';
  if (states.includes('APPROVED')) return 'approved';
  return seen ? 'pending' : 'none';
}

/** Check runs and the combined commit status together. Either can be null when it is hidden. */
export function checkState(runs, combined) {
  const states = (runs ?? []).map((run) => {
    if (run.status !== 'completed') return 'pending';
    return PASSED.has(run.conclusion) ? 'passed' : FAILED.has(run.conclusion) ? 'failed' : 'unknown';
  });
  // The combined state is also "pending" when there are no statuses at all.
  if (combined?.total_count > 0) states.push({ success: 'passed', pending: 'pending', failure: 'failed', error: 'failed' }[combined.state] ?? 'unknown');
  if (states.includes('failed')) return 'failed';
  if (!runs || !combined || states.includes('unknown')) return 'unknown';
  if (states.includes('pending')) return 'pending';
  return states.length ? 'passed' : 'none';
}

export function createGitHub(config, { git, env, fetch, sleep, now, baseUrl, execFile, timeoutMs }) {
  const { host, owner, repo } = locate(config, git);
  const client = createClient({
    label: 'GitHub',
    base: parseBaseUrl(baseUrl ?? apiFor(host)),
    headers: { accept: 'application/vnd.github+json', 'x-github-api-version': API_VERSION },
    ...credentialFor({ host, baseUrl, env, execFile }),
    isDuplicate: (status, text) => status === 422 && /pull request already exists/i.test(text),
    fetch, sleep, now, timeoutMs,
  });
  const root = `/repos/${seg(owner)}/${seg(repo)}`;
  const fullName = `${owner}/${repo}`;

  async function pages(route, query = {}, pick = (data) => data) {
    const out = [];
    let res = await client.get(route, { ...query, per_page: PAGE_SIZE });
    for (let page = 1; ; page++) {
      const items = pick(res.data);
      if (!Array.isArray(items)) throw new ProviderError('server', 'GitHub sent a list in an unexpected form.');
      out.push(...items);
      const next = /<([^>]+)>\s*;[^,]*\brel="?next"?/i.exec(res.headers.get('link') ?? '')?.[1];
      if (!next) return out;
      if (page >= MAX_PAGES) throw new ProviderError('validation', 'GitHub returned too many pages to read completely.');
      res = await client.getLink(next, res.url);
    }
  }

  const visible = async (promise) => { try { return await promise; } catch (e) { if (isHidden(e)) return null; throw e; } };
  const requestedCount = (pr) => (pr.requested_reviewers?.length ?? 0) + (pr.requested_teams?.length ?? 0);

  function toPr(pr, { review = 'unknown', checks = 'unknown' } = {}) {
    if (!pr?.number || !pr.head || !pr.base) throw new ProviderError('server', 'GitHub sent a pull request in an unexpected form.');
    const merged = pr.merged === true || Boolean(pr.merged_at);
    const state = merged ? 'merged' : pr.state === 'open' ? 'open' : 'closed';
    return {
      id: String(pr.number),
      url: client.clean(pr.html_url, 1000),
      title: client.clean(pr.title),
      source: pr.head.ref,
      target: pr.base.ref,
      headSha: pr.head.sha,
      baseSha: pr.base.sha,
      draft: Boolean(pr.draft),
      state,
      review,
      checks,
      mergeable: state === 'open' && typeof pr.mergeable === 'boolean' ? pr.mergeable : null,
      // Before the merge this field holds a temporary test merge, which is not on the target branch.
      mergeCommit: merged ? pr.merge_commit_sha ?? null : null,
      mergedAt: pr.merged_at ?? null,
      updatedAt: pr.updated_at ?? null,
    };
  }

  // One request at a time, which keeps clear of GitHub's secondary rate limits.
  async function getPullRequest(id) {
    const route = `${root}/pulls/${pullId(id)}`;
    const { data: pr } = await client.get(route);
    const basic = toPr(pr);
    const reviews = await visible(pages(`${route}/reviews`));
    const commit = `${root}/commits/${seg(basic.headSha)}`;
    const runs = await visible(pages(`${commit}/check-runs`, { filter: 'latest' }, (d) => d.check_runs));
    const combined = await visible(client.get(`${commit}/status`, { per_page: PAGE_SIZE }));
    return {
      ...basic,
      review: reviews ? reviewState(reviews, { author: pr.user?.id ?? null, requested: requestedCount(pr) }) : 'unknown',
      checks: checkState(runs, combined?.data ?? null),
    };
  }

  return {
    name: 'github',
    live: true,

    async check() {
      try {
        const { data } = await client.get(root);
        // Installation tokens, such as the one in GitHub Actions, have no user.
        const user = await visible(client.get('/user'));
        return { ok: true, repository: data.full_name ?? fullName, login: user?.data.login ?? null, error: null };
      } catch (e) {
        return { ok: false, repository: fullName, login: null, error: { kind: e.kind ?? 'validation', message: client.clean(e.message, 600) } };
      }
    },

    /** Open pull requests come with review and check state. For closed ones those two stay "unknown": use getPullRequest. */
    async findPullRequests({ source, target, state = 'open' } = {}) {
      const list = await pages(`${root}/pulls`, { state: state === 'all' ? 'all' : 'open', head: source && `${owner}:${source}`, base: target });
      // Check again here: another fork can use the same branch name, and the filters are easy to get silently wrong.
      const ours = (pr) => !pr.head?.repo || pr.head.repo.full_name?.toLowerCase() === fullName.toLowerCase();
      const wanted = new Map(list
        .filter((pr) => (!source || (pr.head?.ref === source && ours(pr))) && (!target || pr.base?.ref === target))
        .map((pr) => [pr.number, pr]));
      const out = [];
      for (const pr of wanted.values()) {
        const item = pr.state === 'open' ? await getPullRequest(pr.number) : toPr(pr);
        if (state === 'all' || item.state === 'open') out.push(item);
      }
      return out;
    },

    getPullRequest,

    /**
     * The newest check runs and the commit statuses of one commit, for CI failure recovery: { id, name, status,
     * conclusion, text, url }. The text of a failed run is its output and up to 20 annotations. Null when hidden.
     * `known` holds the IDs of runs already recorded: their annotations are not downloaded again.
     */
    async getCheckRuns(sha, { known = null } = {}) {
      requireText({ sha });
      const commit = `${root}/commits/${seg(sha)}`;
      const runs = await visible(pages(`${commit}/check-runs`, { filter: 'latest' }, (d) => d.check_runs));
      if (!runs) return null;
      const out = []; let read = 0;
      for (const r of runs) {
        const failed = r.status === 'completed' && !PASSED.has(r.conclusion);
        let notes = [];
        if (failed && r.id && !known?.has(String(r.id)) && read++ < 10) notes = (await visible(client.get(`${root}/check-runs/${seg(String(r.id))}/annotations`, { per_page: 20 })))?.data ?? [];
        const text = [r.output?.title, r.output?.summary, r.output?.text, ...(Array.isArray(notes) ? notes.slice(0, 20) : []).map((a) => [a.path, a.title, a.message].filter(Boolean).join(': '))].filter(Boolean).join('\n');
        out.push({ id: String(r.id ?? ''), name: client.clean(r.name ?? '', 200), status: r.status, conclusion: r.conclusion ?? null, text: client.clean(text, 3000), url: client.clean(r.html_url ?? r.details_url ?? '', 1000) });
      }
      const combined = await visible(client.get(`${commit}/status`, { per_page: PAGE_SIZE }));
      for (const s of combined?.data?.statuses ?? []) if (s.state !== 'pending') out.push({ id: `status:${s.id ?? s.context}`, name: client.clean(s.context ?? '', 200), status: 'completed', conclusion: s.state, text: client.clean(s.description ?? '', 3000), url: client.clean(s.target_url ?? '', 1000) });
      return out;
    },

    async createPullRequest({ source, target, title, body = '', draft = false }) {
      requireText({ source, target, title });
      const { data } = await client.post(`${root}/pulls`, {}, { title, head: source, base: target, body, draft: Boolean(draft) });
      if (!data?.number || !data.head || !data.base) throw new ProviderError('uncertain', 'GitHub accepted the request but the answer was incomplete. Look for the pull request before trying again.');
      // No further reads here: a failed read must not look like a failed create.
      return toPr(data, { review: requestedCount(data) ? 'pending' : 'none' });
    },

    /** A new title and description of an open pull request after DevPilot added commits to it. Nothing else changes. */
    async updatePullRequest(id, { title, body = '' }) {
      requireText({ title });
      const { data } = await client.patch(`${root}/pulls/${pullId(id)}`, {}, { title, body });
      if (!data?.number || !data.head || !data.base) throw new ProviderError('uncertain', 'GitHub accepted the change but the answer was incomplete.');
      return toPr(data);
    },

    async getPolicies(target) {
      requireText({ target });
      const notes = []; const checks = []; const other = [];
      let known = true; let count = 0; let review = false;
      const addReview = (p) => {
        const required = p.required_approving_review_count ?? 0;
        const owners = p.require_code_owner_reviews || p.require_code_owner_review;
        count = Math.max(count, required);
        if (required || owners || p.require_last_push_approval) review = true;
        if (owners) notes.push('A code owner must approve changes to files that have an owner.');
        if (p.require_last_push_approval) notes.push('Someone other than the last person to push must approve.');
      };

      const rules = await visible(pages(`${root}/rules/branches/${seg(target)}`));
      if (!rules) { known = false; notes.push('The rulesets for this branch could not be read with the current credentials.'); }
      for (const { type, parameters: p } of rules ?? []) {
        if (type === 'required_status_checks') checks.push(...(p?.required_status_checks ?? []).map((c) => c.context));
        else if (type === 'pull_request') {
          addReview(p ?? {});
          if (p?.required_reviewers?.some((r) => r.minimum_approvals > 0)) { review = true; notes.push('Specific teams must approve changes to some files.'); }
        } else other.push(type);
      }
      if (other.length) notes.push(`Other active rules: ${client.clean(uniq(other).join(', '))}.`);

      // Anyone who can read the repository can see whether a branch is protected. The details need more rights.
      const branch = await visible(client.get(`${root}/branches/${seg(target)}`));
      if (!branch) { known = false; notes.push('The target branch could not be read, so its protection is not known.'); }
      else if (branch.data.protected !== false) {
        try {
          const { data: p } = await client.get(`${root}/branches/${seg(target)}/protection`);
          checks.push(...(p.required_status_checks?.contexts ?? []), ...(p.required_status_checks?.checks ?? []).map((c) => c.context));
          if (p.required_pull_request_reviews) addReview(p.required_pull_request_reviews);
        } catch (e) {
          if (!isHidden(e)) throw e;
          // This answer means that only rulesets protect the branch. Any other 403 or 404 means that the details are hidden.
          if (!/branch not protected/i.test(e.message)) { known = false; notes.push('The branch is protected, but the current credentials cannot read the details.'); }
        }
      }
      return policyResult({ known, review, count, checks, notes });
    },
  };
}
