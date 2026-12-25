// Optional external scanners: semgrep, trivy, checkov and gitleaks. Each runs only when it is already installed, without a
// shell, with a time limit, and only with local configuration: DevPilot never asks a tool to fetch rules or to send
// results anywhere. A tool that is not installed, or has no local rules, is reported as "not run", never as clean. Only the
// JSON report is read; secret values are never kept (gitleaks runs with --redact, and every text is redacted again).
import fs from 'node:fs';
import os from 'node:os';
import { spawn } from 'node:child_process';
import path from 'node:path';
import { clip, sha256, shortId, toPosix } from './util.mjs';
import { findTool } from './supply.mjs';
import { redactLine } from './codescan.mjs';
import { ownEnv } from './git.mjs';

export const TOOL_NAMES = ['semgrep', 'trivy', 'checkov', 'gitleaks'];
const SEMGREP_CONFIG = ['.semgrep.yml', '.semgrep.yaml', 'semgrep.yml', 'semgrep.yaml', '.semgrep'];
const parseJson = (s) => { try { return JSON.parse(String(s ?? '').replace(/^\uFEFF/, '').trim()); } catch { const t = String(s ?? ''); const i = t.search(/[[{]/); try { return i >= 0 ? JSON.parse(t.slice(i)) : null; } catch { return null; } } };
const level = (s) => ({ critical: 'critical', error: 'high', high: 'high', warning: 'medium', medium: 'medium', moderate: 'medium', info: 'low', low: 'low', note: 'low' }[String(s ?? '').toLowerCase()] ?? 'unknown');
const cweOf = (v) => { const m = /CWE-\d{1,5}/i.exec(Array.isArray(v) ? v.join(' ') : String(v ?? '')); return m ? m[0].toUpperCase() : null; };
// A path inside the project: tools give it relative, absolute, or (checkov) with a leading slash for the scanned folder.
const rel = (root, f) => { const p = toPosix(String(f ?? '')).replace(/^\.\//, ''); const r = toPosix(path.resolve(root)); const inRoot = process.platform === 'win32' ? p.toLowerCase().startsWith(`${r.toLowerCase()}/`) : p.startsWith(`${r}/`); return inRoot ? p.slice(r.length + 1) : p.replace(/^\/+/, ''); };

const OUTPUT = 32 * 1024 * 1024;
/** Stops a process and everything it started. Never throws: a stop that cannot start leaves the grace timer to end the wait. */
function stopTree(child) {
  if (!child.pid) return;
  if (process.platform === 'win32') { try { spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true }).on('error', () => { try { child.kill(); } catch { /* gone */ } }); } catch { try { child.kill(); } catch { /* gone */ } } }
  else { try { process.kill(-child.pid, 'SIGKILL'); } catch { try { child.kill('SIGKILL'); } catch { /* gone */ } } }
}

/**
 * Runs a scanner without a shell, with an argument list and a time limit. semgrep, checkov and others start processes of
 * their own, which keep the output open after the scanner itself is stopped. On time-out the whole process tree is
 * stopped (taskkill /T, or the process group elsewhere), and after `graceMs` the result is "timed out" even if the
 * output never closes, so the time limit always ends the wait.
 */
export function runScanner(cmd, args, { cwd, timeout = 300_000, graceMs = 5000 } = {}) {
  return new Promise((resolve) => {
    let out = ''; let err = ''; let timedOut = false; let settled = false; let grace = null; let child;
    const done = (x) => { if (settled) return; settled = true; clearTimeout(timer); clearTimeout(grace); try { child?.stdout?.destroy(); child?.stderr?.destroy(); } catch { /* closed */ } resolve({ stdout: out, stderr: err, timedOut, ...x }); };
    try { child = spawn(cmd, args, { cwd, shell: false, windowsHide: true, detached: process.platform !== 'win32', env: { ...ownEnv(), NO_COLOR: '1' } }); } catch (e) { resolve({ code: null, stdout: '', stderr: '', error: e.code ?? e.message }); return; }
    const timer = setTimeout(() => { timedOut = true; stopTree(child); grace = setTimeout(() => done({ code: null }), graceMs); }, timeout);
    child.stdout.on('data', (d) => { if (out.length < OUTPUT) out += d; });
    child.stderr.on('data', (d) => { if (err.length < 1024 * 1024) err += d; });
    child.on('error', (e) => done({ code: null, error: e.code ?? e.message }));
    child.on('close', (code) => done({ code }));
  });
}

/** How each tool is started, and how its report becomes { rule, file, line, severity, cwe, title, snippet }. */
const TOOLS = {
  semgrep: {
    // Only rules the project keeps itself. Without them semgrep would download rules from its registry.
    prepare: (root) => { const cfg = SEMGREP_CONFIG.find((f) => fs.existsSync(path.join(root, f))); return cfg ? { args: ['--config', cfg, '--json', '--metrics=off', '--disable-version-check', '--quiet', '.'] } : { skip: 'no local rules (.semgrep.yml or a .semgrep folder). DevPilot does not fetch rules from the semgrep registry' }; },
    ok: [0, 1],
    parse: (j) => (Array.isArray(j?.results) ? j.results.map((r) => ({ rule: r.check_id, file: r.path, line: r.start?.line, severity: level(r.extra?.severity), cwe: cweOf(r.extra?.metadata?.cwe), title: r.extra?.message, snippet: /requires login/i.test(r.extra?.lines ?? '') ? '' : r.extra?.lines })) : null),
  },
  trivy: {
    prepare: () => ({ args: ['config', '--format', 'json', '--quiet', '--skip-check-update', '.'] }),
    ok: [0],
    parse: (j) => (j && typeof j === 'object' ? (j.Results ?? []).flatMap((r) => (r.Misconfigurations ?? []).filter((m) => !m.Status || m.Status === 'FAIL').map((m) => ({ rule: m.AVDID ?? m.ID, file: r.Target, line: m.CauseMetadata?.StartLine, severity: level(m.Severity), cwe: cweOf(m.References), title: `${m.Title ?? m.ID}${m.Message ? `: ${m.Message}` : ''}`, snippet: m.CauseMetadata?.Code?.Lines?.find((l) => l.IsCause)?.Content ?? '' }))) : null),
  },
  checkov: {
    prepare: () => ({ args: ['-d', '.', '-o', 'json', '--quiet', '--compact', '--skip-download'] }),
    ok: [0, 1],
    parse: (j) => { const list = Array.isArray(j) ? j : j && typeof j === 'object' ? [j] : null; if (!list) return null; return list.flatMap((x) => (x?.results?.failed_checks ?? []).map((c) => ({ rule: c.check_id, file: c.file_path, line: c.file_line_range?.[0], severity: level(c.severity), cwe: cweOf(c.check_name), title: c.check_name, snippet: '' }))); },
  },
  gitleaks: {
    // The report goes to a temporary file; --redact keeps the values out of it.
    prepare: (root, tmp) => ({ args: ['detect', '--no-git', '--source', '.', '--report-format', 'json', '--report-path', tmp, '--redact', '--no-banner', '--exit-code', '0'], report: tmp }),
    ok: [0],
    parse: (j) => (Array.isArray(j) ? j.map((l) => ({ rule: l.RuleID, file: l.File, line: l.StartLine, severity: 'critical', cwe: 'CWE-798', title: `What looks like a ${l.Description ?? l.RuleID}. The value is not recorded`, snippet: '' })) : null),
  },
};

/**
 * Runs the installed tools. Inject `run` and `which` to test it without them. Returns { tools: [{ tool, status, reason,
 * findings }], complete, summary }: status is scanned, not-run (not installed or no local configuration), failed or timed-out.
 */
export async function runTools(root, { run = runScanner, which = findTool, only = TOOL_NAMES, timeout = 300_000 } = {}) {
  const tools = [];
  for (const name of TOOL_NAMES.filter((t) => only.includes(t))) {
    const t = TOOLS[name]; const bin = which(name);
    if (!bin) { tools.push({ tool: name, status: 'not-run', reason: 'not installed' }); continue; }
    const tmp = path.join(os.tmpdir(), `devpilot-${name}-${process.pid}-${shortId(6)}.json`); const p = t.prepare(root, tmp);
    if (p.skip) { tools.push({ tool: name, status: 'not-run', reason: p.skip }); continue; }
    try {
      const r = await run(bin, p.args, { cwd: root, timeout });
      if (r.error) { tools.push({ tool: name, status: r.error === 'ENOENT' ? 'not-run' : 'failed', reason: r.error === 'ENOENT' ? 'not installed' : `could not start (${r.error})` }); continue; }
      if (r.timedOut) { tools.push({ tool: name, status: 'timed-out', reason: 'took too long and was stopped' }); continue; }
      let text = r.stdout; if (p.report) { try { text = fs.readFileSync(p.report, 'utf8'); } catch { text = ''; } }
      const parsed = t.ok.includes(r.code) ? t.parse(parseJson(text)) : null;
      if (!parsed) { tools.push({ tool: name, status: 'failed', reason: `no usable JSON report (exit ${r.code})${r.stderr ? `: ${clip(redactLine(String(r.stderr).trim().split('\n').slice(-2).join(' ')), 200)}` : ''}` }); continue; }
      tools.push({ tool: name, status: 'scanned', reason: '', findings: parsed.filter((x) => x.rule && x.file) });
    } finally { fs.rmSync(tmp, { force: true }); }
  }
  const ran = tools.filter((t) => t.status === 'scanned'); const broken = tools.filter((t) => ['failed', 'timed-out'].includes(t.status));
  return { tools, complete: ran.length > 0 && broken.length === 0, summary: tools.map((t) => `${t.tool}: ${t.status === 'scanned' ? `ran, ${t.findings.length} finding(s)` : `${t.status === 'not-run' ? 'not run' : t.status} (${t.reason})`}`).join('; ') };
}

/**
 * Findings from the tools' results. The ID is made from the tool, its rule, the file and a hash of the redacted code the
 * tool showed (or the line, when it showed none). A tool's earlier findings count as fixed only after that tool ran again.
 */
export function toolFindings(root, r, idOf) {
  const findings = []; const seen = new Map();
  for (const t of r.tools.filter((x) => x.status === 'scanned')) {
    for (const x of t.findings) {
      const file = rel(root, x.file); const snippet = redactLine(x.snippet ?? '').replace(/\s+/g, ' ');
      const base = `${file}#${snippet ? sha256(snippet).slice(0, 16) : `line ${x.line ?? 0}`}`; const k = `${t.tool}\0${x.rule}\0${base}`; const n = (seen.get(k) ?? 0) + 1; seen.set(k, n);
      findings.push({ id: idOf(t.tool, String(x.rule), n > 1 ? `${base}#${n}` : base), kind: 'tools', tool: t.tool, rule: clip(String(x.rule), 120), subject: file, component: file, location: file, scope: `${t.tool}:${file}`, file, line: Number(x.line) || null, severity: x.severity, cwe: x.cwe,
        title: clip(`${file}${x.line ? `:${x.line}` : ''}: ${redactLine(x.title ?? x.rule)}`, 300), evidence: clip(`${t.tool} rule ${x.rule} in ${file}${x.line ? `, line ${x.line}` : ''}${snippet ? `: ${snippet}` : ''}`, 600),
        remediation: `Follow the advice of ${t.tool} for ${clip(String(x.rule), 80)}. Then run: devpilot security scan --only tools` });
    }
  }
  const ran = new Set(r.tools.filter((x) => x.status === 'scanned').map((x) => x.tool));
  return { findings, covered: { has: (scope) => ran.has(String(scope).split(':')[0]) }, complete: r.complete, summary: r.summary || 'no tool configured' };
}
