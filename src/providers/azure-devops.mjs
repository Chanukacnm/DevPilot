// Azure DevOps Services pull requests over the REST API.
import { fail, uniq } from '../lib/util.mjs';
import { MAX_PAGES, PAGE_SIZE, ProviderError, createClient, fromEnv, isHidden, parseBaseUrl, policyResult, pullId, remoteOf, requireText, seg, toolToken } from './http.mjs';

const HOME = 'https://dev.azure.com';
const V = { 'api-version': '7.1' };
// Policy evaluations and connection data exist only as preview versions, so a plain "7.1" does not work for them.
const PREVIEW = { 'api-version': '7.1-preview.1' };
const AZURE_DEVOPS_RESOURCE = '499b84ac-1321-427f-aa17-267ca6975798';
const TOOL_TOKEN_MS = 10 * 60_000;
const refOf = (branch) => (branch ? `refs/heads/${branch}` : undefined);
const branchOf = (ref) => String(ref ?? '').replace(/^refs\/heads\//, '');

/** { organization, project, repository } from a parsed remote, or null when it is not an Azure DevOps address. */
export function azureRepository(remote) {
  if (!remote) return null;
  const { hostname } = remote;
  let parts = [...remote.parts];
  // SSH: v3/organization/project/repository. The official SSH guide also uses host aliases, which have no dot.
  if (parts[0] === 'v3' && parts.length === 4 && (['ssh.dev.azure.com', 'vs-ssh.visualstudio.com'].includes(hostname) || !hostname.includes('.'))) {
    return { organization: parts[1], project: parts[2], repository: parts[3] };
  }
  let organization;
  if (hostname === 'dev.azure.com') organization = parts.shift();
  else if (/^[^.]+\.visualstudio\.com$/.test(hostname) && hostname !== 'vs-ssh.visualstudio.com') {
    organization = hostname.split('.')[0];
    if (parts[0]?.toLowerCase() === 'defaultcollection') parts = parts.slice(1);
  }
  const at = parts.indexOf('_git');
  if (!organization || at < 0 || at > 1 || parts.length !== at + 2) return null;
  const repository = parts[at + 1];
  // The short form leaves the project out when it has the same name as the repository.
  return { organization, project: at ? parts[0] : repository, repository };
}

function locate(config, git) {
  const names = ['organization', 'project', 'repository'];
  const set = Object.fromEntries(names.map((k) => [k, config.azure?.[k]?.trim()]).filter(([, v]) => v));
  const all = names.every((k) => set[k]) ? set : { ...azureRepository(remoteOf(git, config.remote)), ...set };
  if (names.some((k) => !all[k])) fail('NO_PROVIDER', 'Could not tell the Azure DevOps repository from the Git remote. Set delivery.azure.organization, project and repository.');
  if (names.some((k) => /[/\\]/.test(all[k]))) fail('NO_PROVIDER', 'delivery.azure needs plain names, not addresses.');
  return all;
}

function credentialFor({ baseUrl, env, execFile, now }) {
  let cached = null;
  return async () => {
    const pat = fromEnv(env, ['AZURE_DEVOPS_EXT_PAT']);
    if (pat) return { token: pat, scheme: 'Basic' };
    const system = fromEnv(env, ['SYSTEM_ACCESSTOKEN']);
    if (system) return { token: system, scheme: 'Bearer' };
    // With an explicit address the stored sign-in is not used, because it belongs to another host.
    if (baseUrl) return null;
    // These tokens expire, so ask again from time to time.
    if (!cached || now() - cached.at > TOOL_TOKEN_MS) {
      const token = await toolToken('az', ['account', 'get-access-token', '--resource', AZURE_DEVOPS_RESOURCE, '--query', 'accessToken', '--output', 'tsv'], { env, execFile });
      cached = token && { token, at: now() };
    }
    return cached && { token: cached.token, scheme: 'Bearer' };
  };
}

// Policies are told apart by their settings, because the reference has no complete list of type ids.
const isReviewPolicy = (c) => c.settings?.minimumApproverCount !== undefined || c.settings?.requiredReviewerIds !== undefined;
const isCheckPolicy = (c) => c.settings?.buildDefinitionId !== undefined || c.settings?.statusName !== undefined;
const isActive = (c) => Boolean(c?.isEnabled) && !c.isDeleted;

/** Votes: 10 approved, 5 approved with suggestions, 0 none, -5 waiting for the author, -10 rejected. The author's own vote is no review. */
export function voteState(reviewers, evaluations, author = null) {
  const active = (reviewers ?? []).filter((r) => !r.hasDeclined && !(author && r.id === author));
  if (active.some((r) => r.vote < 0)) return 'changes_requested';
  const waiting = active.some((r) => r.isRequired && !r.vote)
    || (evaluations ?? []).some(({ configuration: c, status }) => isActive(c) && c.isBlocking && isReviewPolicy(c) && status !== 'approved' && status !== 'notApplicable');
  if (!waiting && active.some((r) => r.vote > 0)) return 'approved';
  return waiting || active.length ? 'pending' : 'none';
}

/** Build and status policies. An optional one that has not finished is left out, because it may never be started. */
export function evaluationState(evaluations) {
  if (!evaluations) return 'unknown';
  const states = [];
  for (const { configuration: c, status } of evaluations) {
    if (!isActive(c) || !isCheckPolicy(c) || status === 'notApplicable') continue;
    if (status === 'queued' || status === 'running') { if (c.isBlocking) states.push('pending'); }
    else states.push({ approved: 'passed', rejected: 'failed', broken: 'failed' }[status] ?? 'unknown');
  }
  return ['failed', 'unknown', 'pending', 'passed'].find((s) => states.includes(s)) ?? 'none';
}

/** Only "completed" with a successful merge is merged. While that merge is still queued, the pull request is not finished. */
export function azureState({ status, mergeStatus }) {
  if (status === 'completed') return mergeStatus === 'succeeded' ? 'merged' : mergeStatus === 'queued' ? 'open' : 'closed';
  return status === 'abandoned' ? 'closed' : 'open';
}

const MERGEABLE = { succeeded: true, conflicts: false, failure: false, rejectedByPolicy: false };

export function createAzureDevOps(config, { git, env, fetch, sleep, now, baseUrl, execFile, timeoutMs }) {
  const { organization, project, repository } = locate(config, git);
  const base = parseBaseUrl(baseUrl ?? HOME);
  const client = createClient({
    label: 'Azure DevOps',
    base,
    headers: { accept: 'application/json' },
    credential: credentialFor({ baseUrl, env, execFile, now }),
    missing: 'No Azure DevOps credentials found. Set AZURE_DEVOPS_EXT_PAT, or sign in with "az login".',
    // Invalid credentials can lead to a sign-in page (203, or a redirect to it) instead of a 401.
    isSignIn: (res) => res.status === 203 || (res.status >= 300 && res.status < 400 && /signin|login/i.test(res.headers.get('location') ?? '')),
    isDuplicate: (status, text) => /TF401179/.test(text),
    fetch, sleep, now, timeoutMs,
  });
  const top = `/${seg(organization)}`;
  const area = `${top}/${seg(project)}/_apis`;
  const root = `${area}/git/repositories/${seg(repository)}`;
  // The API returns only its own addresses, so the page address is built here.
  const web = `${base.href.replace(/\/+$/, '')}${top}/${seg(project)}/_git/${seg(repository)}/pullrequest/`;

  function valuesOf({ data }) {
    if (!Array.isArray(data?.value)) throw new ProviderError('server', 'Azure DevOps sent a list in an unexpected form.');
    return data.value;
  }
  const tooMany = () => new ProviderError('validation', 'Azure DevOps returned too many pages to read completely.');

  async function pages(route, query) {
    const out = [];
    for (let page = 0; page < MAX_PAGES; page++) {
      const items = valuesOf(await client.get(route, { ...query, $top: PAGE_SIZE, $skip: page * PAGE_SIZE }));
      out.push(...items);
      if (items.length < PAGE_SIZE) return out;
    }
    throw tooMany();
  }

  /** Policy results for one pull request, or null when they are hidden. */
  async function evaluationsOf(pr) {
    const projectId = pr.repository?.project?.id;
    if (!projectId) return null;
    try {
      return await pages(`${area}/policy/evaluations`, { artifactId: `vstfs:///CodeReview/CodeReviewId/${projectId}/${pr.pullRequestId}`, ...PREVIEW });
    } catch (e) { if (isHidden(e)) return null; throw e; }
  }

  function toPr(pr, { review = voteState(pr?.reviewers, undefined, pr?.createdBy?.id ?? null), checks = 'unknown' } = {}) {
    if (!pr?.pullRequestId || !pr.sourceRefName) throw new ProviderError('server', 'Azure DevOps sent a pull request in an unexpected form.');
    const state = azureState(pr);
    return {
      id: String(pr.pullRequestId),
      url: `${web}${pr.pullRequestId}`,
      title: client.clean(pr.title),
      source: branchOf(pr.sourceRefName),
      target: branchOf(pr.targetRefName),
      // These are the commits of the last merge attempt. They can be a moment behind a new push.
      headSha: pr.lastMergeSourceCommit?.commitId ?? null,
      baseSha: pr.lastMergeTargetCommit?.commitId ?? null,
      draft: Boolean(pr.isDraft),
      state,
      review,
      checks,
      mergeable: state === 'open' ? MERGEABLE[pr.mergeStatus] ?? null : null,
      mergeCommit: state === 'merged' ? pr.lastMergeCommit?.commitId ?? null : null,
      mergedAt: state === 'merged' ? pr.closedDate ?? null : null,
      // Azure DevOps does not report when a pull request last changed.
      updatedAt: pr.closedDate ?? pr.creationDate ?? null,
    };
  }

  async function withPolicies(pr) {
    const evaluations = await evaluationsOf(pr);
    return toPr(pr, { review: voteState(pr.reviewers, evaluations, pr.createdBy?.id ?? null), checks: evaluationState(evaluations) });
  }

  return {
    name: 'azure-devops',
    live: true,

    async check() {
      const name = `${organization}/${project}/${repository}`;
      try {
        await client.get(root, V);
        let login = null;
        try {
          const { data } = await client.get(`${top}/_apis/connectionData`, PREVIEW);
          login = data.authenticatedUser?.properties?.Account?.$value ?? data.authenticatedUser?.providerDisplayName ?? null;
        } catch { /* The name is only informative. */ }
        return { ok: true, repository: name, login: login && client.clean(login), error: null };
      } catch (e) {
        return { ok: false, repository: name, login: null, error: { kind: e.kind ?? 'validation', message: client.clean(e.message, 600) } };
      }
    },

    /** Open pull requests come with check state. For closed ones it stays "unknown": use getPullRequest. */
    async findPullRequests({ source, target, state = 'open' } = {}) {
      const list = await pages(`${root}/pullrequests`, {
        'searchCriteria.status': state === 'all' ? 'all' : 'active',
        'searchCriteria.sourceRefName': refOf(source),
        'searchCriteria.targetRefName': refOf(target),
        ...V,
      });
      // A pull request from a fork can have the same branch name, but it is not our branch.
      const wanted = new Map(list
        .filter((pr) => (!source || (pr.sourceRefName === refOf(source) && !pr.forkSource)) && (!target || pr.targetRefName === refOf(target)))
        .map((pr) => [pr.pullRequestId, pr]));
      const out = [];
      for (const pr of wanted.values()) out.push(azureState(pr) === 'open' ? await withPolicies(pr) : toPr(pr));
      return out;
    },

    async getPullRequest(id) {
      const { data } = await client.get(`${root}/pullrequests/${pullId(id)}`, V);
      return withPolicies(data);
    },

    async createPullRequest({ source, target, title, body = '', draft = false }) {
      requireText({ source, target, title });
      const { data } = await client.post(`${root}/pullrequests`, V, { sourceRefName: refOf(source), targetRefName: refOf(target), title: title.slice(0, 400), description: body.length > 4000 ? `${body.slice(0, 3940)}\n\nThe rest was left out because of the size limit.` : body, isDraft: Boolean(draft) });
      if (!data?.pullRequestId || !data.sourceRefName) throw new ProviderError('uncertain', 'Azure DevOps accepted the request but the answer was incomplete. Look for the pull request before trying again.');
      // No further reads here: a failed read must not look like a failed create.
      return toPr(data);
    },

    /** A new title and description of an open pull request after DevPilot added commits to it. Nothing else changes. */
    async updatePullRequest(id, { title, body = '' }) {
      requireText({ title });
      const { data } = await client.patch(`${root}/pullrequests/${pullId(id)}`, V, { title: title.slice(0, 400), description: body.length > 4000 ? `${body.slice(0, 3940)}\n\nThe rest was left out because of the size limit.` : body });
      if (!data?.pullRequestId || !data.sourceRefName) throw new ProviderError('uncertain', 'Azure DevOps accepted the change but the answer was incomplete.');
      return toPr(data);
    },

    async getPolicies(target) {
      requireText({ target });
      const found = []; const notes = []; const checks = []; const other = [];
      let count = 0; let review = false;
      try {
        const { data: repo } = await client.get(root, V);
        let token = null;
        for (let page = 0; page === 0 || token; page++) {
          if (page >= MAX_PAGES) throw tooMany();
          const res = await client.get(`${area}/git/policy/configurations`, { repositoryId: repo.id, refName: refOf(target), $top: PAGE_SIZE, continuationToken: token, ...V });
          found.push(...valuesOf(res));
          token = res.headers.get('x-ms-continuationtoken');
        }
      } catch (e) {
        if (!isHidden(e)) throw e;
        return policyResult({ known: false, review: false, count: 0, checks: [], notes: ['The branch policies could not be read with the current credentials.'] });
      }
      for (const c of found) {
        if (!isActive(c) || !c.isBlocking) continue;
        const s = c.settings ?? {};
        const partial = s.filenamePatterns?.length > 0;
        const scope = partial ? ' This applies to some files only.' : '';
        if (s.requiredReviewerIds !== undefined) {
          notes.push(`Specific reviewers must approve.${scope}`);
          if (!partial) { review = true; count = Math.max(count, s.minimumApproverCount ?? 1); }
        } else if (s.minimumApproverCount !== undefined) {
          count = Math.max(count, s.minimumApproverCount);
          review ||= s.minimumApproverCount > 0;
        } else if (isCheckPolicy(c)) {
          const name = client.clean(s.buildDefinitionId !== undefined ? s.displayName || `Build ${s.buildDefinitionId}` : [s.statusGenre, s.statusName].filter(Boolean).join('/'));
          checks.push(name);
          if (partial) notes.push(`${name}:${scope}`);
        } else other.push(c.type?.displayName ?? 'unnamed policy');
      }
      if (other.length) notes.push(`Other required policies: ${client.clean(uniq(other).join(', '))}.`);
      return policyResult({ known: true, review, count, checks, notes });
    },
  };
}
