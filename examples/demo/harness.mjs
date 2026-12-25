// Temporary projects and scripted agents, for the demonstration and the tests. The scripted agents stand in for the language model only.
// The engine, Git, the test runs and the state are real.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createContext, claimCoordinator } from '../../src/lib/context.mjs';
import { activate } from '../../src/lib/activation.mjs';
import { acceptPlan, afterPlanning, applyStage, initProject, skipStages } from '../../src/lib/bootstrap.mjs';
import { advance, run, setRun } from '../../src/lib/engine.mjs';
import { agentStarted, completeWorker, launchDecision } from '../../src/lib/workers.mjs';
import { resolveApproval } from '../../src/lib/approvals.mjs';
import { findingsOf } from '../../src/lib/review.mjs';
import { taskDir } from '../../src/lib/workspace.mjs';
import { ownEnv } from '../../src/lib/git.mjs';

// Without inherited Git variables: run from a Git hook, GIT_DIR would point every command at the developer's own repository.
export const git = (dir, ...args) => { const r = spawnSync('git', args, { cwd: dir, encoding: 'utf8', windowsHide: true, env: ownEnv() }); if (r.status !== 0) throw new Error(`git ${args.join(' ')}: ${r.stderr}`); return r.stdout.trim(); };
export const write = (dir, file, text) => { const p = path.join(dir, file); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
export const read = (dir, file) => fs.readFileSync(path.join(dir, file), 'utf8');

export function tempDir(t, name = 'devpilot-test-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), name)));
  t?.after(() => { try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }); } catch { /* a handle is still open; the system cleans its temp folder */ } });
  return dir;
}

/** A small existing project with one commit and, if wanted, a local bare repository as its remote. */
export function makeProject(t, { files = {}, settings = {}, remote = false, branch = null, session = 'session-1', now, init = {} } = {}) {
  const root = tempDir(t); git(root, 'init', '-q', '-b', 'main'); git(root, 'config', 'user.name', 'Sample Developer'); git(root, 'config', 'user.email', 'dev@example.invalid'); git(root, 'config', 'core.autocrlf', 'false');
  write(root, 'package.json', '{"name":"sample","type":"module","private":true}\n'); write(root, 'src/base.mjs', 'export const base = 1;\n'); write(root, 'tests/base.test.mjs', "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { base } from '../src/base.mjs';\ntest('base', () => assert.equal(base, 1));\n");
  for (const [f, text] of Object.entries(files)) write(root, f, text);
  git(root, 'add', '.'); git(root, 'commit', '-q', '-m', 'Existing project');
  let origin = null;
  if (remote) { origin = tempDir(t, 'devpilot-origin-'); git(origin, 'init', '-q', '--bare', '-b', 'main'); git(root, 'remote', 'add', 'origin', origin); git(root, 'push', '-q', 'origin', 'main'); }
  // A developer's own branch, checked out before DevPilot starts: pull requests need a source branch other than their target.
  if (branch) git(root, 'checkout', '-q', '-b', branch);
  initProject(root, { name: 'Sample', settings: { concurrency: { maxWorkers: 4, reviewers: 2, testRunners: 2 }, capabilities: { enabled: false }, ...settings }, ...init });
  const ctx = createContext(root, { session, ...(now ? { now } : {}) });
  return { root, origin, ctx };
}

export const task = (id, extra = {}) => ({ id, kind: 'task', title: `Add ${id}`, files: [`src/${id.toLowerCase()}.mjs`, `tests/${id.toLowerCase()}.test.mjs`], tests: [`tests/${id.toLowerCase()}.test.mjs`], acceptance: [`${id} returns its name`], ...extra });

export function start(ctx, items, { approve = true, env = { CLAUDE_CONFIG_DIR: path.join(ctx.root, '.no-config'), DEVPILOT_MANAGED_DIR: path.join(ctx.root, '.no-managed') } } = {}) {
  activate(ctx, { env }); claimCoordinator(ctx); setRun(ctx, 'running'); // as /devpilot:start does with its first "devpilot next"
  ctx.store.transact((d, emit) => { acceptPlan(ctx, d, emit, { items }, [], { strict: false }); skipStages(d, emit, 'test plan'); afterPlanning(ctx, d, emit); });
  if (approve) approveAll(ctx);
}
export const approveAll = (ctx) => ctx.store.transact((d, emit) => { for (const a of Object.values(d.approvals)) if (a.status === 'pending') resolveApproval(ctx, d, emit, a.id, 'approved', { source: 'user-prompt', text: `approve ${a.id}` }); });

let agentNo = 0;
/** Start an agent the way Claude Code reports it, without finishing it. */
export function launch(ctx, w) { const agentId = `agent-${++agentNo}`; const r = launchDecision(ctx, { prompt: w.prompt, agentType: `devpilot:${w.agent}`, toolUseId: `tool-${agentNo}` }); if (!r.allow) throw new Error(r.reason); agentStarted(ctx, { agentId, agentType: `devpilot:${w.agent}` }); return agentId; }
export const finish = (ctx, w, agentId, result) => completeWorker(ctx, w.id, { ticket: w.id, ...result }, { runtime: true, agentId, applyStage });

export const defaults = {
  builder({ dir, item }) { const n = item.id.toLowerCase(); write(dir, `src/${n}.mjs`, `export const ${n.replace(/\W/g, '_')} = () => '${n}';\n`); write(dir, `tests/${n}.test.mjs`, `import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ${n.replace(/\W/g, '_')} as f } from '../src/${n}.mjs';\ntest('${n}', () => assert.equal(f(), '${n}'));\n`); return { status: 'completed', summary: `${item.id} done` }; },
  reviewer({ d, item, w }) { return { verdict: 'pass', summary: 'Checked', acceptance: item.acceptance.map((a) => ({ id: a.id, result: 'MET', evidence: 'the test proves it' })), findings: [], verified: findingsOf(d, item).filter((f) => f.status === 'FIXED').map((f) => ({ finding: f.id, result: 'verified', evidence: `seen in ${w.snapshot}` })) }; },
  fixer({ d, item }) { return { status: 'completed', summary: 'Fixed', fixes: findingsOf(d, item).filter((f) => ['OPEN', 'REOPENED'].includes(f.status)).map((f) => ({ finding: f.id, result: 'fixed', explanation: 'corrected' })) }; },
};

/** Run everything until nothing can continue. `agents` overrides how each role behaves. */
export async function drive(ctx, agents = {}, { rounds = 80, provider = null, onRound = null, until = null } = {}) {
  const log = [];
  for (let i = 0; i < rounds; i++) {
    const r = await advance(ctx); log.push(r);
    const live = r.started.map((w) => ({ w, id: launch(ctx, w) }));
    // Real agents need minutes. The background process delivers earlier work in that time.
    if (live.length && ctx.config.delivery.authorized) log.push({ runner: await run(ctx, { provider, watch: false, sleep: async () => {} }) });
    for (const { w, id } of live) {
      const d = ctx.state; const item = d.items[w.item]; const role = w.stage ? 'stage' : w.role; const dir = item ? taskDir(ctx, item) : ctx.root;
      const result = await (agents[role] ?? defaults[role])({ ctx, d, item, w, dir }); if (result === null) continue;
      const done = finish(ctx, w, id, result); log.push({ w, done }); if (!done.accepted && !done.final) throw new Error(`${w.id} ${role}: ${done.reason}`);
    }
    const why = await run(ctx, { provider, watch: false, sleep: async () => {} }); log.push({ runner: why });
    if (onRound) await onRound(i, ctx); if (until?.(ctx)) break;
    if (!r.started.length && !/work is ready|needs attention/.test(why)) break;
  }
  return log;
}
