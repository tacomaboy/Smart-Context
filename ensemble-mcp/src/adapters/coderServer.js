import { runProcess } from '../proc.js';

export const CODER_HEALTH_URL = 'http://127.0.0.1:11436/health';
export const CODER_START_SCRIPT =
  process.env.ENSEMBLE_CODER_START_SCRIPT ||
  'C:\\Users\\jason\\Desktop\\LLM Projects\\Razzmatazz\\tools\\start_coder_server.ps1';

async function isHealthy(healthUrl, signal) {
  try {
    const res = await fetch(healthUrl, { signal: AbortSignal.any([signal, AbortSignal.timeout(5000)].filter(Boolean)) });
    if (!res.ok) return false;
    const body = await res.json();
    return body?.status === 'ok';
  } catch {
    return false;
  }
}

function sleep(ms, signal) {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
  });
}

/**
 * Make sure the local coder server answers /health with status "ok", starting it if needed.
 * healthUrl, startScript, pollLimitMs and pollIntervalMs are injectable for tests.
 */
export async function ensureCoderServer(signal, opts = {}) {
  const {
    healthUrl = CODER_HEALTH_URL,
    startScript = CODER_START_SCRIPT,
    pollLimitMs = 10 * 60 * 1000,
    pollIntervalMs = 2000,
  } = opts;

  if (await isHealthy(healthUrl, signal)) return;

  // The script is shared machine state: never pass it the job's signal or a timeout, so cancelling a
  // job cannot kill a half-loaded server. The signal only stops our waiting.
  let scriptFailure = null;
  const scriptDone = runProcess({ exe: startScript }).then(
    (r) => {
      if (r.code !== 0) {
        const tail = `${r.stderr}\n${r.stdout}`.trim().slice(-1000);
        scriptFailure = new Error(`Local coder start script exited with code ${r.code}${tail ? `: ${tail}` : ''}`);
      }
    },
    (err) => { scriptFailure = new Error(`Local coder start script failed to run: ${err.message}`); },
  );

  const deadline = Date.now() + pollLimitMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Cancelled while waiting for the local coder server');
    await Promise.race([sleep(pollIntervalMs, signal), scriptDone]);
    if (scriptFailure) throw scriptFailure;
    if (signal?.aborted) throw new Error('Cancelled while waiting for the local coder server');
    if (await isHealthy(healthUrl, signal)) return;
  }
  throw new Error(`Local coder server did not become healthy within ${Math.round(pollLimitMs / 1000)}s`);
}
