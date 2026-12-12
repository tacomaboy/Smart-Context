import { fileURLToPath } from 'node:url';
import path from 'node:path';
import fs from 'node:fs';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function loadAgents(filePath) {
  const content = fs.readFileSync(filePath, 'utf8');
  const agentsArr = JSON.parse(content);
  if (!Array.isArray(agentsArr)) {
    throw new Error('Agents file must contain a JSON array');
  }

  const agents = {};
  const validKinds = new Set(['agent', 'chat']);
  const validAdapters = new Set(['claude', 'claude-local', 'codex', 'chat']);

  for (const agent of agentsArr) {
    if (!agent.id) {
      throw new Error('Agent missing required field "id"');
    }
    if (agents[agent.id]) {
      throw new Error(`Duplicate agent id: ${agent.id}`);
    }
    if (!validKinds.has(agent.kind)) {
      throw new Error(`Invalid kind "${agent.kind}" for agent "${agent.id}"`);
    }
    if (!validAdapters.has(agent.adapter)) {
      throw new Error(`Invalid adapter "${agent.adapter}" for agent "${agent.id}"`);
    }
    if (typeof agent.concurrency !== 'number' || agent.concurrency < 1 || !Number.isInteger(agent.concurrency)) {
      throw new Error(`Invalid concurrency for agent "${agent.id}": must be a positive integer`);
    }

    agents[agent.id] = agent;
  }

  return agents;
}

export function loadConfig() {
  const agentsPath = process.env.ENSEMBLE_AGENTS_FILE || path.join(ROOT, 'agents.json');
  const configPath = path.join(ROOT, 'config.json');

  const agents = loadAgents(agentsPath);

  let config;
  try {
    const content = fs.readFileSync(configPath, 'utf8');
    config = JSON.parse(content);
  } catch (err) {
    if (err.code === 'ENOENT') {
      config = {};
    } else {
      throw err;
    }
  }

  const defaultOrchestrator = config.default_orchestrator ?? 'claude';
  const { prices = {}, timeouts = {} } = config;

  // Remove keys starting with '_'
  const cleanedPrices = {};
  for (const [k, v] of Object.entries(prices)) {
    if (!k.startsWith('_')) {
      cleanedPrices[k] = v;
    }
  }

  return {
    agents,
    defaultOrchestrator,
    prices: cleanedPrices,
    timeouts
  };
}
