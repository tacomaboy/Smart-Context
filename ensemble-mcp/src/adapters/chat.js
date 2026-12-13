import fs from 'node:fs';
import { execFileSync } from 'node:child_process';
import { checkSendable } from '../paths.js';
import { loadConfig } from '../config.js';
import { ensureCoderServer } from './coderServer.js';

export { ensureCoderServer };

function readRegistryKey(envName) {
  try {
    const out = execFileSync('reg', ['query', 'HKCU\\Environment', '/v', envName], {
      encoding: 'utf8', windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    const m = out.match(new RegExp(`${envName}\\s+REG_\\w+\\s+(.+)`));
    return m ? m[1].trim() : null;
  } catch {
    return null;
  }
}

/** Env var first, then the Windows user registry. Sources are injectable for tests. */
export function getApiKey(envName, { env = process.env, registry = readRegistryKey } = {}) {
  const fromEnv = env[envName];
  if (fromEnv && fromEnv.trim() !== '') return fromEnv.trim();
  const fromReg = registry(envName);
  return typeof fromReg === 'string' && fromReg.trim() !== '' ? fromReg.trim() : null;
}

export function getDeepseekKey(sources = {}) {
  return getApiKey('DEEPSEEK_API_KEY', sources);
}

export function getDeployKey(sources = {}) {
  return getApiKey('DEPLOY_API_KEY', sources);
}

/** Returns the prepare hook for the dispatcher: starts the local server for group 'local'. */
export function prepareFor(agentDef) {
  if (agentDef?.group === 'local') return (ctx) => ensureCoderServer(ctx?.signal);
  return null;
}

function computeCost(prices, model, usage) {
  const p = prices?.[model];
  if (!p || !usage) return 0;
  const prompt = usage.prompt_tokens ?? 0;
  const out = usage.completion_tokens ?? 0;
  const cachedHit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens;
  let inCost;
  if (cachedHit != null && p.in_cached != null) {
    const hit = Math.min(prompt, Math.max(0, Number(cachedHit) || 0));
    const miss = usage.prompt_cache_miss_tokens ?? Math.max(prompt - hit, 0);
    inCost = hit * p.in_cached + miss * p.in;
  } else {
    inCost = prompt * p.in;
  }
  return (inCost + out * (p.out ?? 0)) / 1e6;
}

function isRefused(err) {
  const codes = [err?.code, err?.cause?.code, ...(err?.cause?.errors ?? []).map((e) => e.code)];
  return codes.includes('ECONNREFUSED');
}

export async function chatRun(agentDef, { task, files = [], cwd, rolePrompt, model } = {}, ctx = {}) {
  // Check every file before any network I/O.
  const sendable = [];
  for (const f of files) {
    const r = checkSendable(cwd, f);
    if (!r.ok) throw new Error(`Refusing to send "${f}": ${r.reason}`);
    sendable.push({ name: f, abs: r.abs });
  }

  const isLocal = agentDef.group === 'local';
  const keyEnv = agentDef.apiKeyEnv || (isLocal ? null : 'DEEPSEEK_API_KEY');
  let key = null;
  if (keyEnv) {
    key = getApiKey(keyEnv, ctx.keySources);
    if (!key) throw new Error(`${keyEnv} is not set (checked the environment and HKCU\\Environment)`);
  }

  const blocks = sendable.map(({ name, abs }) => `File: ${name}\n\`\`\`\n${fs.readFileSync(abs, 'utf8')}\n\`\`\``);
  const userContent = blocks.length ? `${task}\n\n${blocks.join('\n\n')}` : task;
  const messages = [];
  if (rolePrompt) messages.push({ role: 'system', content: rolePrompt });
  messages.push({ role: 'user', content: userContent });

  const useModel = model || agentDef.model;
  const body = JSON.stringify({ model: useModel, messages, temperature: 0 });
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;

  let res;
  let lastErr;
  for (const base of agentDef.baseUrls ?? []) {
    try {
      res = await fetch(`${base.replace(/\/+$/, '')}/chat/completions`, {
        method: 'POST', headers, body, signal: ctx.signal,
      });
      break;
    } catch (err) {
      lastErr = err;
      if (!isRefused(err)) throw err;
    }
  }
  if (!res) throw new Error(`Could not connect to any base URL for ${agentDef.id}: ${lastErr?.cause?.code ?? lastErr?.message}`);

  const text = await res.text();
  if (!res.ok) throw new Error(`${agentDef.id} request failed with HTTP ${res.status}: ${text.slice(0, 500)}`);
  const data = JSON.parse(text);
  const msg = data?.choices?.[0]?.message;
  const rawContent = msg?.content;
  const content =
    typeof rawContent === 'string' && rawContent.trim() === '' && typeof msg?.reasoning_content === 'string' && msg.reasoning_content.trim() !== ''
      ? msg.reasoning_content
      : rawContent;
  if (typeof content !== 'string') throw new Error(`${agentDef.id} response had no message content`);

  const usage = data.usage;
  const result = {
    text: content,
    model: data.model ?? useModel,
    tokensIn: usage?.prompt_tokens,
    tokensOut: usage?.completion_tokens,
    costUsd: isLocal ? 0 : computeCost(loadConfig().prices, useModel, usage),
    billing: isLocal ? 'local' : 'api',
  };
  return result;
}
