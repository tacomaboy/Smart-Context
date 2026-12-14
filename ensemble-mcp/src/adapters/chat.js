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
  const headers = { 'content-type': 'application/json' };
  if (key) headers.authorization = `Bearer ${key}`;
  const body = { model: useModel, messages, temperature: 0 };
  if (agentDef.maxTokens) body.max_tokens = agentDef.maxTokens;
  if (agentDef.stream) {
    body.stream = true;
    body.stream_options = { include_usage: true };
  }

  // A streaming thinker that can be asked again from its notes gets its own deadline, short of the job's
  // run timer, so a reply still going when time runs out is cut here, keeping what it has, instead of the
  // job timer discarding everything that was already streamed and paid for.
  const deadlineMs = agentDef.stream && agentDef.salvageOnLength
    ? agentDef.thinkMs ?? (agentDef.runMs ? Math.max(agentDef.runMs - SALVAGE_RESERVE_MS, 60_000) : null)
    : null;
  const first = await postChat(agentDef, headers, body, ctx.signal, deadlineMs);
  const usages = [first.usage];
  const thought = typeof first.reasoning === 'string' ? first.reasoning : '';
  const hasAnswer = typeof first.content === 'string' && first.content.trim() !== '';
  const limit = first.cutByDeadline
    ? `${duration(deadlineMs)} time limit`
    : body.max_tokens ? `${body.max_tokens}-token output limit` : 'output limit';
  const cutNote = (what) => `\n\n[cut off: the reply reached its ${what}]`;
  let text;
  let salvaged = false;

  if (first.finishReason === 'length' && !hasAnswer && agentDef.salvageOnLength && thought.trim() !== '') {
    // It thought until it hit the limit and never wrote an answer. Ask once more with thinking off,
    // handing it its own notes, so the thinking already paid for is not thrown away.
    const notesTask = `${userContent}\n\n---\nYou already worked through this task in the private notes below, but ran out of room before writing your answer. Using them, write the final answer now, in the form the task asks for. Do not continue the notes.\n\n<notes>\n${thought}\n</notes>`;
    const again = await postChat(agentDef, headers, {
      ...body,
      messages: [...(rolePrompt ? [{ role: 'system', content: rolePrompt }] : []), { role: 'user', content: notesTask }],
      thinking: { type: 'disabled' },
      max_tokens: SALVAGE_MAX_TOKENS,
    }, ctx.signal, null);
    usages.push(again.usage);
    if (typeof again.content !== 'string' || again.content.trim() === '') {
      throw new Error(`${agentDef.id} spent its whole ${limit} thinking and wrote no answer, even when asked again from its notes`);
    }
    const tail = again.finishReason === 'length' ? cutNote(`${SALVAGE_MAX_TOKENS}-token output limit`) : '';
    text = `(${agentDef.id} spent its whole ${limit} thinking, so this answer was written afterwards from its notes, without further thinking.)\n\n${again.content}${tail}`;
    salvaged = true;
  } else if (hasAnswer) {
    text = first.finishReason === 'length' ? `${first.content}${cutNote(limit)}` : first.content;
  } else if (thought.trim() !== '') {
    // Some servers put the whole reply in reasoning_content. If it stopped at the limit, say so.
    text = first.finishReason === 'length'
      ? `(No answer: the reply reached its ${limit} while still thinking. Its reasoning so far follows.)\n\n${thought}`
      : thought;
  } else if (typeof first.content !== 'string') {
    throw new Error(`${agentDef.id} response had no message content`);
  } else {
    throw new Error(first.finishReason === 'length'
      ? `${agentDef.id} hit its ${limit} before writing an answer`
      : `${agentDef.id} returned an empty answer (finish_reason ${first.finishReason ?? 'missing'})`);
  }

  const sum = (pick) => usages.reduce((n, u) => (u && pick(u) != null ? (n ?? 0) + pick(u) : n), undefined);
  const prices = isLocal ? null : loadConfig().prices;
  return {
    text,
    model: first.model ?? useModel,
    tokensIn: sum((u) => u.prompt_tokens),
    tokensOut: sum((u) => u.completion_tokens),
    thinkingTokens: first.usage?.completion_tokens_details?.reasoning_tokens,
    finishReason: first.cutByDeadline ? 'deadline' : first.finishReason,
    salvaged,
    costUsd: isLocal ? 0 : usages.reduce((n, u) => n + computeCost(prices, useModel, u), 0),
    billing: isLocal ? 'local' : 'api',
  };
}

// Output limit for the no-thinking follow-up that turns a thinking model's notes into an answer.
const SALVAGE_MAX_TOKENS = 16384;
// Time kept back from an agent's runMs for that follow-up.
const SALVAGE_RESERVE_MS = 5 * 60_000;

function duration(ms) {
  return ms >= 60_000 ? `${Math.round(ms / 60_000)}-minute` : `${Math.round(ms / 1000)}-second`;
}

/**
 * POSTs one chat completion, trying each base URL in turn while it refuses connections. With deadlineMs,
 * a streamed reply still running at the deadline is cut and returned as far as it got (cutByDeadline).
 */
async function postChat(agentDef, headers, body, signal, deadlineMs) {
  let deadline = null;
  let timer = null;
  if (deadlineMs) {
    const cut = new AbortController();
    timer = setTimeout(() => cut.abort(), deadlineMs);
    deadline = cut.signal;
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
  }
  try {
    let res;
    let lastErr;
    for (const base of agentDef.baseUrls ?? []) {
      try {
        res = await fetch(`${base.replace(/\/+$/, '')}/chat/completions`, {
          method: 'POST', headers, body: JSON.stringify(body), signal,
        });
        break;
      } catch (err) {
        lastErr = err;
        if (!isRefused(err)) throw err;
      }
    }
    if (!res) throw new Error(`Could not connect to any base URL for ${agentDef.id}: ${lastErr?.cause?.code ?? lastErr?.message}`);
    if (!res.ok) {
      const text = await res.text();
      throw new Error(`${agentDef.id} request failed with HTTP ${res.status}: ${text.slice(0, 500)}`);
    }
    return body.stream ? await readStream(agentDef, res, deadline) : await readJson(res);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/** A plain JSON reply, as { content, reasoning, finishReason, usage, model }. */
async function readJson(res) {
  const data = JSON.parse(await res.text());
  const choice = data?.choices?.[0];
  return {
    content: choice?.message?.content,
    reasoning: choice?.message?.reasoning_content,
    finishReason: choice?.finish_reason ?? null,
    usage: data.usage,
    model: data.model,
  };
}

/**
 * A streamed (server-sent events) reply, in the same shape as readJson. Streaming keeps a long reply
 * alive: Node's fetch gives up when response headers take over 5 minutes, and a model that thinks for
 * 100K+ tokens takes far longer than that before a plain JSON reply would start.
 */
async function readStream(agentDef, res, deadline) {
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage;
  let model;
  let done = false;
  let data = []; // the data: lines of the event being read
  const dispatch = () => {
    if (!data.length) return;
    const payload = data.join('\n');
    data = [];
    if (payload.trim() === '[DONE]') { done = true; return; }
    let chunk;
    try {
      chunk = JSON.parse(payload);
    } catch {
      throw new Error(`${agentDef.id} sent a stream event that is not JSON: ${payload.slice(0, 500)}`);
    }
    if (!chunk || typeof chunk !== 'object') return;
    if (chunk.error) throw new Error(`${agentDef.id} stream error: ${JSON.stringify(chunk.error).slice(0, 500)}`);
    model = chunk.model ?? model;
    if (chunk.usage) usage = chunk.usage;
    const choice = chunk.choices?.[0];
    if (!choice) return;
    if (typeof choice.delta?.content === 'string') content += choice.delta.content;
    if (typeof choice.delta?.reasoning_content === 'string') reasoning += choice.delta.reasoning_content;
    if (choice.finish_reason) finishReason = choice.finish_reason;
  };
  const line = (l) => {
    if (l === '') dispatch(); // a blank line ends an event
    else if (l.startsWith('data:')) data.push(l.slice(l.startsWith('data: ') ? 6 : 5));
    // other fields and ": keep-alive" comments are ignored
  };
  const decoder = new TextDecoder();
  let buf = '';
  try {
    for await (const part of res.body) {
      buf += decoder.decode(part, { stream: true });
      let nl;
      while ((nl = buf.indexOf('\n')) >= 0) {
        line(buf.slice(0, nl).replace(/\r$/, ''));
        buf = buf.slice(nl + 1);
      }
    }
  } catch (err) {
    if (!deadline?.aborted) throw err;
    return { content, reasoning, finishReason: 'length', usage, model, cutByDeadline: true };
  }
  buf += decoder.decode();
  if (buf !== '') line(buf.replace(/\r$/, ''));
  dispatch();
  if (!done && !finishReason) {
    throw new Error(`${agentDef.id} stream ended before the reply finished (${content.length} answer characters received)`);
  }
  return { content, reasoning, finishReason, usage, model };
}
