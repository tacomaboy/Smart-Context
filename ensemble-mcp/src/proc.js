import { spawn } from 'node:child_process';

export function killTree(pid) {
  return new Promise((resolve) => {
    if (!pid) return resolve();
    const k = spawn('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
    k.on('error', () => resolve());
    k.on('close', () => resolve());
  });
}

function mergeEnv(base, overrides) {
  if (!overrides) return base;
  const out = { ...base };
  const isWin = process.platform === 'win32';
  for (const [k, v] of Object.entries(overrides)) {
    if (isWin) {
      const lower = k.toLowerCase();
      for (const existing of Object.keys(out)) {
        if (existing.toLowerCase() === lower) delete out[existing];
      }
    } else {
      delete out[k];
    }
    if (v !== undefined) out[k] = v;
  }
  return out;
}

export function runProcess({ exe, args = [], cwd, env, stdinText, timeoutMs, signal, onPid } = {}) {
  return new Promise((resolve, reject) => {
    let cmd = exe;
    let cmdArgs = args;
    if (/\.ps1$/i.test(exe)) {
      cmd = 'powershell';
      cmdArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', exe, ...args];
    }
    if (signal?.aborted) {
      return resolve({ code: null, stdout: '', stderr: '', timedOut: false, killed: true });
    }
    const child = spawn(cmd, cmdArgs, {
      cwd,
      env: mergeEnv(process.env, env),
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    if (onPid && child.pid) onPid(child.pid);
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let killed = false;
    let timer;
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });

    const kill = () => {
      killed = true;
      killTree(child.pid);
    };
    const onAbort = () => kill();
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
    if (timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
    }
    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    child.on('error', (err) => {
      cleanup();
      reject(err);
    });
    child.on('close', (code) => {
      cleanup();
      resolve({ code, stdout, stderr, timedOut, killed });
    });

    child.stdin.on('error', () => {});
    child.stdin.end(stdinText ?? '');
  });
}
