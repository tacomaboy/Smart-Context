import fs from 'node:fs';
import path from 'node:path';
import { ensembleHome } from './paths.js';

function logFile() {
  return path.join(ensembleHome(), 'calls.jsonl');
}

export function appendEvent(evt) {
  fs.mkdirSync(ensembleHome(), { recursive: true });
  const line = JSON.stringify({ ...evt, ts: new Date().toISOString() }) + '\n';
  fs.appendFileSync(logFile(), line);
}

export function readEvents({ since, agent } = {}) {
  let content;
  try {
    content = fs.readFileSync(logFile(), 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const events = [];
  for (const line of content.split('\n')) {
    if (!line.trim()) continue;
    let evt;
    try {
      evt = JSON.parse(line);
    } catch {
      continue; // skip malformed lines
    }
    if ((agent === undefined || evt.agent === agent) &&
        (since === undefined || evt.ts >= since)) {
      events.push(evt);
    }
  }
  return events;
}
