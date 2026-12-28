// Where a task's result belongs. Nearly all work belongs to the project. Generated skills, agents and helper scripts
// belong to a small separate repository in .devpilot/capabilities, so that they go through exactly the same snapshots,
// five reviews, tests and commits as product code, without ever entering the project's own history.
import fs from 'node:fs';
import path from 'node:path';
import { Git } from './git.mjs';
import { fileURLToPath } from 'node:url';
import { policyFingerprint } from './config.mjs';

export const CAPABILITY_DIR = '.devpilot/capabilities';
const IDENTITY = { name: 'DevPilot', email: 'capabilities@devpilot.invalid' };
// Tests of generated capabilities run before anybody has reviewed them, so they run in the sandbox as well.
const SANDBOX = path.join(path.dirname(fileURLToPath(import.meta.url)), 'sandbox.mjs');
const TESTS = { discover: [{ pattern: '**/*.test.mjs', command: ['node', SANDBOX, '{file}'], kind: 'test', timeoutSeconds: 120, resources: [], deterministic: true }], units: [], mappings: [], environment: [], deliveryScope: 'affected' };

export const isCapability = (item) => item?.space === 'capabilities';
/** Tasks that count as project work. Capability tasks are tools for the work, not part of the scope. */
// The checks and review of commits DevPilot did not make (T11-a) are no part of the plan: the user approved them on their own.
export const projectWork = (list) => list.filter((i) => !isCapability(i) && !i.inclusion);

export function capabilityGit(ctx) {
  const dir = path.join(ctx.root, CAPABILITY_DIR);
  const git = new Git(dir, { identity: IDENTITY });
  if (!fs.existsSync(path.join(dir, '.git'))) {
    fs.mkdirSync(dir, { recursive: true });
    git.run(['init', '--quiet', '-b', 'main']);
    git.run(['config', 'core.autocrlf', 'false']);
    git.run(['commit', '--quiet', '--allow-empty', '-m', 'Start of generated capabilities']);
  }
  return git;
}

/** The context for one task: the same state and rules, with the repository and test settings of its space. */
export function scoped(ctx, item) {
  if (!isCapability(item) || ctx.space === 'capabilities') return ctx;
  const config = ctx.config;
  // Copy getters as getters, so that "state" stays current.
  const out = Object.defineProperties({}, Object.getOwnPropertyDescriptors(ctx));
  const put = (k, value) => Object.defineProperty(out, k, { value, enumerable: true, configurable: true, writable: true });
  put('space', 'capabilities'); put('policy', policyFingerprint(config)); put('git', capabilityGit(ctx));
  put('config', { ...config, workspace: { ...config.workspace, strategy: 'worktree', link: [] }, tests: { ...config.tests, ...TESTS } });
  return out;
}
export const homeDir = (ctx) => (ctx.space === 'capabilities' ? path.join(ctx.root, CAPABILITY_DIR) : ctx.root);
