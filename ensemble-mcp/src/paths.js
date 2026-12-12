import path from 'node:path';
import fs from 'node:fs';
import os from 'node:os';

export function ensembleHome() {
  const env = process.env.ENSEMBLE_HOME;
  return env && env.trim() !== '' ? env : path.join(os.homedir(), '.ensemble');
}

export function jobDir(jobId) {
  const dir = path.join(ensembleHome(), 'jobs', String(jobId));
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function checkSendable(cwd, file) {
  const abs = path.resolve(cwd, file);
  const rel = path.relative(cwd, abs);

  // Reject if rel is empty, absolute, or starts with ..
  if (rel === '' || path.isAbsolute(rel) || rel === '..' || rel.startsWith('..' + path.sep)) {
    return { ok: false, reason: 'outside the working directory' };
  }

  const segments = rel.split(/[\\/]/).map((s) => s.toLowerCase());
  if (segments.some((s) => s === '.git' || s === '.ssh' || s === '.aws')) {
    return { ok: false, reason: 'VCS, SSH or AWS metadata' };
  }

  const basename = path.basename(rel).toLowerCase();
  if (basename.startsWith('.env')) {
    return { ok: false, reason: 'environment file' };
  }

  if (basename.startsWith('credentials')) {
    return { ok: false, reason: 'credentials file' };
  }

  if (basename.startsWith('id_')) {
    return { ok: false, reason: 'SSH key' };
  }

  if (/\.(pem|key|p12)$/i.test(basename)) {
    return { ok: false, reason: 'key or certificate' };
  }

  return { ok: true, abs };
}
