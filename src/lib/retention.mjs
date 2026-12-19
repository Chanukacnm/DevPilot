// Retention of visual check runs in .devpilot/artifacts/visual-tests/<task>/run-*/. Each run holds screenshots and
// difference images, so they add up. The newest runs of each task are kept (retention.visualRuns, 20 by default).
//
// Never deleted: the expected images rendered from the approved prototype (visual-tests/expected, the baselines), any
// folder that is not a run, any run that a finding or the latest result of a check names, any file an artifact version
// in the manifest lists, and anything that is not a plain folder inside visual-tests (a link is never followed).
import fs from 'node:fs';
import path from 'node:path';
import { ARTIFACT_DIR, readManifest } from './artifacts.mjs';
import { toPosix } from './util.mjs';

export const VISUAL_RUNS_KEPT = 20;
const BASE = `${ARTIFACT_DIR}/visual-tests`;
const RUN = /^run-[\w.-]{1,80}$/;

const dirs = (abs) => { try { return fs.readdirSync(abs, { withFileTypes: true }).filter((e) => e.isDirectory() && !e.isSymbolicLink()); } catch { return []; } };

/** Run folders (relative, forward slashes) that something still names. */
function protectedRuns(root, state) {
  const keep = new Set(); const note = (text) => { for (const m of String(text ?? '').matchAll(/\.devpilot\/artifacts\/visual-tests\/[\w.-]+\/run-[\w.-]+/g)) keep.add(m[0]); };
  const ev = Object.values(state?.evidence ?? {}); const newest = new Map();
  for (const e of ev) if (e?.visual?.out && (!newest.has(e.unit) || newest.get(e.unit).n < e.n)) newest.set(e.unit, e);
  for (const e of newest.values()) keep.add(e.visual.out);
  for (const f of Object.values(state?.findings ?? {})) if (!['VERIFIED', 'SUPERSEDED'].includes(f?.status)) { note(f?.evidence); note(f?.actual); note(f?.correction); }
  // An artifact version may have been made from files of a run: its paths stay.
  for (const a of Object.values(readManifest(root).artifacts ?? {})) for (const v of a?.versions ?? []) for (const f of v?.files ?? []) note(`${BASE}/${f?.path ?? ''}`);
  return keep;
}

/**
 * Delete the oldest run folders of each task beyond `keep`. Returns { kept, deleted, protected } as relative paths.
 * `current` (a run just written) is always kept. Folder names start with the run's time, so their order is their age.
 */
export function pruneVisualRuns(root, { keep = VISUAL_RUNS_KEPT, state = null, current = null } = {}) {
  const n = Number.isInteger(keep) && keep >= 1 ? keep : VISUAL_RUNS_KEPT;
  const base = path.join(root, ...BASE.split('/')); const out = { kept: [], deleted: [], protected: [] };
  let real; try { real = fs.realpathSync(base); } catch { return out; }
  const named = protectedRuns(root, state); if (current) named.add(toPosix(current));
  for (const task of dirs(base)) {
    // expected holds the baselines; a version folder vN belongs to an artifact. Neither is ever touched.
    if (task.name === 'expected' || /^v\d+$/.test(task.name)) continue;
    const runs = dirs(path.join(base, task.name)).map((e) => e.name).filter((x) => RUN.test(x)).sort().reverse();
    runs.forEach((name, i) => {
      const rel = `${BASE}/${task.name}/${name}`;
      if (i < n) { out.kept.push(rel); return; }
      if (named.has(rel)) { out.protected.push(rel); return; }
      const abs = path.join(base, task.name, name);
      try {
        const inside = path.relative(real, fs.realpathSync(abs));
        if (!inside || inside.startsWith('..') || path.isAbsolute(inside) || fs.lstatSync(abs).isSymbolicLink()) { out.protected.push(rel); return; }
        fs.rmSync(abs, { recursive: true, force: true, maxRetries: 3 }); out.deleted.push(rel);
      } catch { out.protected.push(rel); }
    });
  }
  return out;
}
