// Builds the release: dist/devpilot-flow-<version>.zip, its checksum and a list of every file with its hash.
// The same commit always gives the same bytes. Only committed files are packed, and only after the checks pass.
//
//   node scripts/build-package.mjs [--allow-changes]
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { Git } from '../src/lib/git.mjs';

const root = path.join(path.dirname(fileURLToPath(import.meta.url)), '..'); const git = new Git(root); const sha = (b) => createHash('sha256').update(b).digest('hex');
export const PACKED = /^(?:\.claude-plugin|agents|bin|docs|examples|hooks|schemas|skills|src|assets\/(?:branding|screenshots))\/|^(?:package\.json|README\.md|CHANGELOG\.md|CONTRIBUTING\.md|ROADMAP\.md|SECURITY\.md|LICENSE)$/;

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
const crc32 = (b) => { let c = 0xffffffff; for (const x of b) c = CRC[(c ^ x) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
/** A plain ZIP file with a fixed date, so that the result depends on the content alone. */
export function zip(files) {
  const parts = []; const central = []; let at = 0; const DATE = 0x5c21; // 2026-01-01
  for (const { name, data, mode } of files) {
    const n = Buffer.from(name); const z = deflateRawSync(data, { level: 9 }); const h = Buffer.alloc(30); h.writeUInt32LE(0x04034b50, 0); h.writeUInt16LE(20, 4); h.writeUInt16LE(0x0800, 6); h.writeUInt16LE(8, 8); h.writeUInt16LE(0, 10); h.writeUInt16LE(DATE, 12); h.writeUInt32LE(crc32(data), 14); h.writeUInt32LE(z.length, 18); h.writeUInt32LE(data.length, 22); h.writeUInt16LE(n.length, 26);
    const c = Buffer.alloc(46); c.writeUInt32LE(0x02014b50, 0); c.writeUInt16LE(0x0314, 4); h.copy(c, 6, 4, 30); c.writeUInt32LE(((0o100000 | mode) << 16) >>> 0, 38); c.writeUInt32LE(at, 42); parts.push(h, n, z); central.push(c, n); at += h.length + n.length + z.length;
  }
  const dir = Buffer.concat(central); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(files.length, 8); end.writeUInt16LE(files.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}
/** Read such a file back. Used to check the result and to unpack it. */
export function unzip(buf) {
  const out = []; let p = buf.readUInt32LE(buf.length - 6);
  for (let i = buf.readUInt16LE(buf.length - 12); i > 0; i--) { if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('The archive is damaged'); const n = buf.readUInt16LE(p + 28); const at = buf.readUInt32LE(p + 42); const name = buf.toString('utf8', p + 46, p + 46 + n); const start = at + 30 + buf.readUInt16LE(at + 26) + buf.readUInt16LE(at + 28); const data = inflateRawSync(buf.subarray(start, start + buf.readUInt32LE(p + 20))); if (crc32(data) !== buf.readUInt32LE(p + 16)) throw new Error(`${name} is damaged`); if (name.startsWith('/') || name.split('/').includes('..')) throw new Error(`${name} is not an allowed path`); out.push({ name, data, mode: (buf.readUInt32LE(p + 38) >>> 16) & 0o777 }); p += 46 + n + buf.readUInt16LE(p + 30) + buf.readUInt16LE(p + 32); }
  return out;
}

/** The tests and repository checks are not packed, so the packed package.json keeps only the scripts that work there. */
export function packed(name, data) {
  if (name !== 'package.json') return data;
  const p = JSON.parse(data.toString('utf8')); p.scripts = Object.fromEntries(Object.entries(p.scripts ?? {}).filter(([k]) => k === 'demo'));
  return Buffer.from(`${JSON.stringify(p, null, 2)}\n`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const open = git.dirty(); if (open.length && !process.argv.includes('--allow-changes')) { console.error(`Commit first. ${open.length} file(s) are not committed: ${open.slice(0, 5).map((d) => d.file).join(', ')}`); process.exit(1); }
  const check = spawnSync(process.execPath, [path.join(root, 'scripts/check.mjs')], { encoding: 'utf8' }); process.stdout.write(check.stdout); if (check.status !== 0) process.exit(1); // null: it was stopped or never started
  const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); const commit = git.head();
  const rows = git.zlist(['ls-tree', '-r', '-z', commit]).map((r) => { const t = r.indexOf('\t'); return { name: r.slice(t + 1), mode: r.startsWith('100755') ? 0o755 : 0o644 }; }).filter((f) => PACKED.test(f.name));
  const files = rows.map((f) => ({ ...f, data: packed(f.name, git.run(['show', `${commit}:${f.name}`], { raw: true }).out) })).sort((a, b) => (a.name < b.name ? -1 : 1));
  const manifest = { name: 'devpilot-flow', version, commit, files: Object.fromEntries(files.map((f) => [f.name, sha(f.data)])) }; files.push({ name: 'MANIFEST.json', mode: 0o644, data: Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`) });
  const out = zip(files); for (const f of unzip(out)) if (f.name !== 'MANIFEST.json' && sha(f.data) !== manifest.files[f.name]) throw new Error(`${f.name} was not packed correctly`);
  const dist = path.join(root, 'dist'); fs.mkdirSync(dist, { recursive: true }); const name = `devpilot-flow-${version}.zip`; fs.writeFileSync(path.join(dist, name), out); fs.writeFileSync(path.join(dist, `${name}.sha256`), `${sha(out)}  ${name}\n`);
  console.log(`dist/${name}: ${files.length} files, ${Math.round(out.length / 1024)} KB\nsha256 ${sha(out)}\ncommit ${commit}`);
}
