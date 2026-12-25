// Git access. Arguments are always passed as a list, never through a shell. Nothing here resets, stashes, rebases,
// force-pushes, or creates, switches or deletes branches. Task snapshots use a private index file, so the user's staging area is untouched.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fail, redact, shortId, toPosix } from './util.mjs';

const ALLOWED = new Set(['add', 'branch', 'cat-file', 'check-ref-format', 'commit', 'commit-tree', 'config', 'diff', 'diff-tree', 'fetch', 'for-each-ref', 'hash-object', 'init', 'log', 'ls-files', 'ls-remote', 'ls-tree', 'merge', 'merge-base', 'merge-tree', 'push', 'read-tree', 'remote', 'rev-list', 'rev-parse', 'show', 'status', 'symbolic-ref', 'update-index', 'update-ref', 'version', 'worktree', 'write-tree']);
const FORBIDDEN = [/^--force(=|$)/, /^--force-with-lease/, /^-f$/, /^\+/, /^--no-verify$/, /^--mirror$/, /^--delete$/, /^--amend$/, /^--upload-pack/, /^--receive-pack/, /^--exec/, /^ext::/];

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';

// The branch is the user's: DevPilot never creates, switches, renames, moves or deletes a branch, and makes a worktree only
// when the caller says that the user's approval of task worktrees is recorded (allow: ['add'], see branch-policy.mjs).
// A push names its target explicitly; delivery decides which branch that may be.
const BRANCH_READS = /^(?:--list|--show-current|-r|--remotes|-a|--all|-v|-vv|--no-color|--format=.*)$/;
function branchPolicy(verb, args, allow) {
  const rest = args.slice(1); const cut = rest.indexOf('--'); const opts = cut < 0 ? rest : rest.slice(0, cut);
  if (verb === 'branch' && !opts.every((a) => BRANCH_READS.test(a))) fail('GIT_POLICY', 'DevPilot does not create, rename or delete branches.');
  if (verb === 'symbolic-ref' && opts.filter((a) => !a.startsWith('-')).length > 1) fail('GIT_POLICY', 'DevPilot does not switch branches.');
  if (verb === 'update-ref' && opts.some((a) => /^refs\/heads\//.test(a))) fail('GIT_POLICY', 'DevPilot does not move or create branches.');
  if (verb === 'worktree' && opts[0] === 'add' && !allow.includes('add')) fail('GIT_POLICY', 'A task worktree is made only after the user approves task worktrees.');
}

const SHA = /^[0-9a-f]{40}$/; const TREES = new Map();
// update-ref of HEAD, and read-tree into the real index (a private index file is named in GIT_INDEX_FILE).
const movesHead = (verb, args, env) => (verb === 'update-ref' && args.slice(1).some((a) => a === 'HEAD')) || (verb === 'read-tree' && !env?.GIT_INDEX_FILE);
const realDir = (p) => { let r = path.resolve(p); try { r = fs.realpathSync.native(r); } catch { /* compared as written */ } r = path.normalize(r); return process.platform === 'win32' ? r.toLowerCase() : r; };
const sameDir = (a, b) => realDir(a) === realDir(b);

// Variables that point Git at another repository or index, for example when DevPilot runs under a Git hook. The folder alone
// says which repository is meant, so they are never inherited; a private index is given by the caller.
const ELSEWHERE = new Set(['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_NAMESPACE', 'GIT_INDEX_FILE', 'GIT_OBJECT_DIRECTORY']);
/** This process's environment without the Git variables that would point a Git command at another repository. */
export const ownEnv = () => Object.fromEntries(Object.entries(process.env).filter(([k]) => !ELSEWHERE.has(k.toUpperCase())));

export class Git {
  constructor(cwd, { identity = null, root = null } = {}) { this.cwd = cwd; this.identity = identity; this.root = root; }
  /** Git in another folder: a task's or a check's own copy. It remembers the project's folder, see ownCopyOnly. */
  at(cwd) { return new Git(cwd, { identity: this.identity, root: this.root ?? this.cwd }); }

  run(args, { input, env, ok = false, raw = false, allow = [], timeout = 120_000 } = {}) {
    const verb = args[0];
    if (!ALLOWED.has(verb)) fail('GIT_VERB', `Git command "${verb}" is not allowed.`);
    const cut = args.indexOf('--'); for (const a of cut < 0 ? args : args.slice(0, cut)) if (FORBIDDEN.some((re) => re.test(a)) && !allow.includes(a)) fail('GIT_FLAG', `Git option "${a}" is not allowed.`);
    branchPolicy(verb, args, allow);
    if (movesHead(verb, args, env)) this.ownCopyOnly(verb);
    // A file system monitor is a program named in the repository's own settings. It is not needed here and never started.
    const pre = ['-c', 'core.quotepath=false', '-c', 'core.longpaths=true', '-c', 'core.fsmonitor=false'];
    if (this.identity) pre.push('-c', `user.name=${this.identity.name}`, '-c', `user.email=${this.identity.email}`);
    const r = spawnSync('git', [...pre, ...args], { cwd: this.cwd, input, encoding: raw ? 'buffer' : 'utf8', maxBuffer: 256 * 1024 * 1024, windowsHide: true, timeout, env: { ...ownEnv(), GIT_TERMINAL_PROMPT: '0', GIT_OPTIONAL_LOCKS: '0', LC_ALL: 'C', ...env } });
    if (r.error) fail('GIT_FAILED', `git ${verb} could not run: ${r.error.message}`);
    const res = { code: r.status, out: raw ? r.stdout : r.stdout.replace(/\r?\n$/, ''), err: redact(r.stderr.toString().trim()) };
    if (r.status !== 0 && !ok) fail('GIT_FAILED', `git ${verb} failed: ${res.err || `exit ${r.status}`}`, { verb, code: r.status });
    return res;
  }
  /**
   * Moving HEAD or resetting the index is done only in a task's or a check's own copy. If that folder lost its .git, Git would
   * look upwards and act on the user's repository instead: detach its branch or reset the files staged there.
   */
  ownCopyOnly(verb) {
    const top = this.root ? spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: this.cwd, encoding: 'utf8', windowsHide: true, env: ownEnv() }) : null;
    const ok = top && top.status === 0 && sameDir(top.stdout.trim(), this.cwd) && !sameDir(this.cwd, this.root);
    if (!ok) fail('GIT_POLICY', `DevPilot runs git ${verb} on HEAD or the index only in a working copy of its own, and ${this.cwd} is not one.`);
  }
  text(args, opts) { return this.run(args, opts).out; }
  try(args, opts) { const r = this.run(args, { ...opts, ok: true }); return r.code === 0 ? r.out : null; }

  isRepo() { try { return this.try(['rev-parse', '--is-inside-work-tree']) === 'true'; } catch { return false; } }
  top() { return this.text(['rev-parse', '--show-toplevel']); }
  /** The checked-out commit and branch are asked for constantly. The common case is read from the files, the rest by Git. */
  headFile() {
    try { const dir = path.join(this.cwd, '.git'); const m = /^(?:ref: (refs\/heads\/[^\s]+)|([0-9a-f]{40}))\s*$/.exec(fs.readFileSync(path.join(dir, 'HEAD'), 'utf8')); return m ? { dir, ref: m[1] ?? null, sha: m[2] ?? null } : null; } catch { return null; } // linked working copies have a file here
  }
  head() {
    const h = this.headFile(); if (h?.sha) return h.sha;
    if (h?.ref) { try { const v = fs.readFileSync(path.join(h.dir, h.ref), 'utf8').trim(); if (SHA.test(v)) return v; } catch { /* packed or not born yet */ } }
    return this.try(['rev-parse', '--verify', '-q', 'HEAD^{commit}']);
  }
  branch() { const h = this.headFile(); return h ? h.ref?.slice('refs/heads/'.length) ?? null : this.try(['symbolic-ref', '--short', '-q', 'HEAD']); }
  resolve(ref) { return this.try(['rev-parse', '--verify', '-q', `${ref}^{commit}`]); }
  tree(ref) {
    if (!SHA.test(ref)) return this.text(['rev-parse', '--verify', `${ref}^{tree}`]);
    if (!TREES.has(ref)) TREES.set(ref, this.text(['rev-parse', '--verify', `${ref}^{tree}`])); // the tree of a commit never changes
    return TREES.get(ref);
  }
  hasRemote(name) { return (this.try(['remote']) ?? '').split('\n').includes(name); }
  isAncestor(a, b) { return this.run(['merge-base', '--is-ancestor', a, b], { ok: true }).code === 0; }
  mergeBase(a, b) { return this.try(['merge-base', a, b]); }
  validBranch(name) { return /^[A-Za-z0-9][\w./&@-]*$/.test(name) && this.run(['check-ref-format', '--branch', name], { ok: true }).code === 0; }

  lines(args, opts) { const t = this.text(args, opts); return t ? t.split('\n') : []; }
  zlist(args, opts) { return this.text(args, opts).split('\0').filter(Boolean); }

  /** Files that differ from HEAD, including untracked ones, with ignored files left out. */
  dirty() {
    const out = []; const parts = this.run(['status', '--porcelain=v1', '-z', '--untracked-files=all']).out.split('\0');
    for (let i = 0; i < parts.length; i++) {
      if (!parts[i]) continue;
      const code = parts[i].slice(0, 2); const file = toPosix(parts[i].slice(3));
      out.push({ code, file });
      if (/[RC]/.test(code)) { i++; out.push({ code: 'D ', file: toPosix(parts[i]) }); }
    }
    return out;
  }
  staged() { return this.zlist(['diff', '--cached', '--name-only', '-z']).map(toPosix); }
  changedBetween(a, b, paths = null) { const all = this.zlist(['diff', '--name-only', '--no-renames', '-z', a, b]).map(toPosix); if (!paths) return all; const only = new Set(paths); return all.filter((f) => only.has(f)); }
  diff(a, b, paths = []) { return this.text(['diff', '--no-color', '--no-ext-diff', '--no-textconv', a, b, ...(paths.length ? ['--', ...paths] : [])]); }
  /**
   * What a change adds, by file, as text. Files that Git calls binary are included, because secrets also sit in UTF-16 text
   * and in files with special attributes. Headers are told apart by their position, not by how a line begins.
   */
  added(a, b) {
    const names = this.changedBetween(a, b); const parts = names.length ? this.run(['diff', '--no-color', '--no-ext-diff', '--no-textconv', '--no-renames', '--text', '-U0', a, b]).out.split(/^diff --git .*$/m).slice(1) : [];
    return new Map(names.map((f, i) => { const at = (parts[i] ?? '').search(/^@@/m); return [f, at < 0 ? '' : parts[i].slice(at).split('\n').filter((l) => l.startsWith('+')).map((l) => l.slice(1)).join('\n').replaceAll('\0', '')]; }));
  }
  numstat(a, b) {
    return this.lines(['diff', '--numstat', '--no-renames', a, b]).map((l) => { const [add, del, ...f] = l.split('\t'); return { file: f.join('\t'), added: Number(add) || 0, deleted: Number(del) || 0 }; });
  }
  blobs(ref, paths = null) {
    const m = new Map();
    for (const row of this.zlist(['ls-tree', '-r', '-z', ref, ...(paths?.length ? ['--', ...paths] : [])])) { const t = row.indexOf('\t'); const [mode, , id] = row.slice(0, t).split(' '); m.set(row.slice(t + 1), `${mode}:${id}`); }
    return m;
  }

  withIndex(fn) {
    const file = path.join(os.tmpdir(), `devpilot-index-${process.pid}-${shortId(6)}`);
    try { return fn({ GIT_INDEX_FILE: file }); } finally { fs.rmSync(file, { force: true }); fs.rmSync(`${file}.lock`, { force: true }); }
  }

  /** A tree made of `base` plus the working-tree content of `files` (missing files become deletions). */
  treeFrom(base, files) {
    return this.withIndex((env) => {
      if (base) this.run(['read-tree', base], { env }); else this.run(['read-tree', '--empty'], { env });
      const list = files.map(toPosix);
      // A folder in the place of a file means that the file is gone. A folder with its own repository is a submodule.
      const here = new Set(list.filter((f) => { try { const p = path.join(this.cwd, f); return !fs.lstatSync(p).isDirectory() || fs.existsSync(path.join(p, '.git')); } catch { return false; } }));
      const present = list.filter((f) => here.has(f)); const gone = list.filter((f) => !here.has(f));
      if (gone.length) this.run(['update-index', '--force-remove', '-z', '--stdin'], { env, input: `${gone.join('\0')}\0` });
      if (present.length) this.run(['update-index', '--add', '-z', '--stdin'], { env, input: `${present.join('\0')}\0` });
      return this.text(['write-tree'], { env });
    });
  }
  commitTree(tree, parents, message, env) { return this.text(['commit-tree', tree, ...parents.flatMap((p) => ['-p', p]), '-F', '-'], { input: message, env }); }

  /** Three-way merge of two commits without touching any working tree. */
  mergeTrees(base, ours, theirs) {
    const r = this.run(['merge-tree', '--write-tree', '--name-only', '--no-messages', `--merge-base=${base}`, ours, theirs], { ok: true });
    if (r.code !== 0 && r.code !== 1) fail('GIT_FAILED', `git merge-tree failed: ${r.err}`);
    const [tree, ...conflicts] = r.out.split('\n').filter(Boolean);
    return { clean: r.code === 0, tree, conflicts: r.code === 0 ? [] : conflicts };
  }
  fileAt(ref, file) { return this.try(['show', `${ref}:${toPosix(file)}`]); }
  remoteHead(remote, branch) {
    const r = this.run(['ls-remote', '--heads', remote, `refs/heads/${branch}`], { ok: true });
    if (r.code !== 0) return { ok: false, error: r.err };
    return { ok: true, sha: r.out ? r.out.split(/\s/)[0] : null };
  }
}
