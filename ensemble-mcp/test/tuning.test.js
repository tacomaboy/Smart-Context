import { test, beforeEach, afterEach } from 'node:test';
import { strict as assert } from 'node:assert';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_AGENT_IDS,
  DEFAULT_TUNING,
  agentAvailability,
  applyPreset,
  findDemotedAgents,
  loadTuning,
  renderGuidePolicy,
  resolveDeepseekModel,
  sanitizeTuning,
  saveTuning,
} from '../src/tuning.js';

let tempDir;
let oldHome;

beforeEach(() => {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ensemble-tuning-'));
  oldHome = process.env.ENSEMBLE_HOME;
  process.env.ENSEMBLE_HOME = tempDir;
});

afterEach(() => {
  if (oldHome === undefined) delete process.env.ENSEMBLE_HOME;
  else process.env.ENSEMBLE_HOME = oldHome;
  fs.rmSync(tempDir, { recursive: true, force: true });
});

test('loadTuning returns defaults when tuning.json is missing or invalid', () => {
  const t = loadTuning();
  assert.equal(t.preset, 'balanced');
  assert.equal(t.quality_bias, 50);
  assert.equal(t.escalation.classifier_fallback, 'deterministic');
  fs.writeFileSync(path.join(tempDir, 'tuning.json'), '{bad json');
  assert.equal(loadTuning().preset, 'balanced');
});

test('saveTuning round-trips atomically and sanitizes fields', () => {
  const saved = saveTuning({
    preset: 'custom',
    quality_bias: 150,
    default_orchestrator: 'codex',
    agents: {
      claude: { enabled: false, disabled_until: '2027-01-01T00:00:00Z', note: 'out of tokens' },
    },
    escalation: { classifier_fallback: 'deepseek', min_acceptance_pct: -5 },
  });
  assert.equal(saved.quality_bias, 100);
  assert.equal(saved.default_orchestrator, 'codex');
  assert.equal(saved.escalation.classifier_fallback, 'deepseek');
  assert.equal(saved.escalation.min_acceptance_pct, 0);
  const loaded = loadTuning();
  assert.equal(loaded.agents.claude.enabled, false);
  assert.equal(loaded.agents.claude.note, 'out of tokens');
});

test('applyPreset updates dial and profiles while preserving agent cooldowns', () => {
  const base = sanitizeTuning({
    default_orchestrator: 'codex',
    agents: { claude: { enabled: false, disabled_until: null, note: 'quota' } },
  });
  const savings = applyPreset(base, 'savings');
  assert.equal(savings.preset, 'savings');
  assert.equal(savings.quality_bias, 15);
  assert.equal(savings.agents.claude.enabled, false);
  assert.equal(savings.agents.claude.note, 'quota');
  assert.equal(savings.default_orchestrator, 'codex');

  const quality = applyPreset(savings, 'quality');
  assert.equal(quality.preset, 'quality');
  assert.equal(quality.quality_bias, 85);
  assert.equal(quality.profiles.coding.edit_order[0], 'codex');
});

test('agentAvailability handles disabled, active cooldown, and expired cooldown', () => {
  const now = Date.parse('2026-12-11T12:00:00Z');
  const t = sanitizeTuning({
    agents: {
      claude: { enabled: false, disabled_until: null, note: 'manual off' },
      codex: { enabled: true, disabled_until: '2026-12-11T14:00:00Z', note: '5h limit' },
      deepseek: { enabled: true, disabled_until: '2026-12-11T10:00:00Z', note: 'expired' },
    },
  });
  assert.equal(agentAvailability(t, 'claude', now).available, false);
  assert.equal(agentAvailability(t, 'claude', now).reason, 'disabled');
  assert.equal(agentAvailability(t, 'codex', now).available, false);
  assert.equal(agentAvailability(t, 'codex', now).reason, 'cooldown');
  assert.equal(agentAvailability(t, 'deepseek', now).available, true);
});

test('findDemotedAgents and renderGuidePolicy reflect live state', () => {
  const stats = [
    { agent: 'local-agent', judged: 6, accepted_pct: 40 },
    { agent: 'codex', judged: 2, accepted_pct: 0 },
  ];
  const demoted = findDemotedAgents(stats, DEFAULT_TUNING.escalation);
  assert.deepEqual(demoted, [{ agent: 'local-agent', judged: 6, accepted_pct: 40 }]);

  const t = applyPreset(DEFAULT_TUNING, 'savings');
  t.agents.claude = { enabled: false, disabled_until: null, note: 'out of tokens' };
  const md = renderGuidePolicy(t, { stats, localBusy: true });
  assert.match(md, /Preset: `savings`/);
  assert.match(md, /DeepSeek model: `auto`/);
  assert.match(md, /BUSY/);
  assert.match(md, /`claude`: disabled manually \(out of tokens\)/);
  assert.match(md, /Low-acceptance demotions: `local-agent` \(40% over 6\)/);
});

test('deepseek_model validates, persists across presets, and resolves cleanly', () => {
  assert.equal(loadTuning().deepseek_model, 'auto');
  assert.equal(sanitizeTuning({ deepseek_model: 'bogus' }).deepseek_model, 'auto');

  const proPinned = saveTuning({ deepseek_model: 'deepseek-v4-pro' });
  assert.equal(proPinned.deepseek_model, 'deepseek-v4-pro');
  assert.equal(applyPreset(proPinned, 'savings').deepseek_model, 'deepseek-v4-pro');
  assert.match(renderGuidePolicy(proPinned), /DeepSeek model: `deepseek-v4-pro` \(pinned/);

  // Auto mode resolution rules
  const savings = applyPreset(DEFAULT_TUNING, 'savings');
  const balanced = applyPreset(DEFAULT_TUNING, 'balanced');
  const quality = applyPreset(DEFAULT_TUNING, 'quality');

  assert.equal(resolveDeepseekModel(savings, { tool: 'delegate' }), 'deepseek-flash');
  assert.equal(resolveDeepseekModel(savings, { tool: 'review' }), 'deepseek-v4-pro');
  assert.equal(resolveDeepseekModel(savings, { tool: 'council' }), 'deepseek-v4-pro');
  assert.equal(resolveDeepseekModel(savings, { tool: 'consult' }), 'deepseek-v4-pro');

  assert.equal(resolveDeepseekModel(balanced, { tool: 'delegate' }), 'deepseek-v4-pro');
  assert.equal(resolveDeepseekModel(balanced, { tool: 'review' }), 'deepseek-v4-pro');
  assert.equal(resolveDeepseekModel(balanced, { tool: 'route' }), 'deepseek-flash');
  assert.equal(resolveDeepseekModel(balanced, { tool: 'delegate', role: 'classifier' }), 'deepseek-flash');

  assert.equal(resolveDeepseekModel(quality, { tool: 'delegate' }), 'deepseek-v4-pro');
  assert.equal(resolveDeepseekModel(quality, { tool: 'route' }), 'deepseek-flash');

  // Explicit override beats pinned & auto
  assert.equal(resolveDeepseekModel(proPinned, { tool: 'delegate', explicitModel: 'deepseek-flash' }), 'deepseek-flash');
  assert.equal(resolveDeepseekModel(proPinned, { tool: 'delegate' }), 'deepseek-v4-pro');

  const flashPinned = sanitizeTuning({ deepseek_model: 'deepseek-flash' });
  assert.equal(resolveDeepseekModel(flashPinned, { tool: 'review' }), 'deepseek-flash');

  assert.ok(DEFAULT_AGENT_IDS.includes('deploy'));
  assert.equal(sanitizeTuning({ escalation: { classifier_fallback: 'deploy' } }).escalation.classifier_fallback, 'deploy');
  assert.ok(applyPreset(DEFAULT_TUNING, 'savings').profiles.review.consult_agents.includes('deploy'));
  assert.ok(applyPreset(DEFAULT_TUNING, 'balanced').profiles.review.consult_agents.includes('deploy'));
  assert.ok(applyPreset(DEFAULT_TUNING, 'quality').profiles.review.consult_agents.includes('deploy'));
});
