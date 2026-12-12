import fs from 'node:fs';
import path from 'node:path';
import { runProcess } from './proc.js';

/**
 * Snapshot of the working tree: Map<path, signature>. The signature combines the git
 * status code with size+mtime so that edits to an already-dirty file are still noticed.
 * Returns null when cwd is not a git repo (or git fails).
 */
export async function gitSnapshot(cwd) {
  let r;
  try {
    r = await runProcess({ exe: 'git', args: ['status', '--porcelain=v1', '-z', '-uall'], cwd, timeoutMs: 30000 });
  } catch {
    return null;
  }
  if (r.code !== 0) return null;
  // Porcelain paths are relative to the repo root; resolve them there, report them relative to cwd.
  let root = cwd;
  try {
    const t = await runProcess({ exe: 'git', args: ['rev-parse', '--show-toplevel'], cwd, timeoutMs: 30000 });
    if (t.code === 0 && t.stdout.trim()) root = path.resolve(t.stdout.trim());
  } catch { /* fall back to cwd */ }
  const map = new Map();
  const parts = r.stdout.split('\0');
  for (let i = 0; i < parts.length; i++) {
    const entry = parts[i];
    if (entry.length < 4) continue;
    const status = entry.slice(0, 2);
    const abs = path.resolve(root, entry.slice(3));
    const file = path.relative(path.resolve(cwd), abs).split(path.sep).join('/');
    if (status[0] === 'R' || status[0] === 'C') i++; // next entry is the original path
    let sig = status;
    try {
      const st = fs.statSync(abs);
      sig += `:${st.size}:${Math.trunc(st.mtimeMs)}`;
    } catch {
      sig += ':gone';
    }
    map.set(file, sig);
  }
  return map;
}

/** Paths whose status/signature differs between two snapshots (either may be null). */
export function changedBetween(a, b) {
  if (!a || !b) return [];
  const out = [];
  for (const [file, sig] of b) if (a.get(file) !== sig) out.push(file);
  for (const file of a.keys()) if (!b.has(file)) out.push(file);
  return out.sort();
}
