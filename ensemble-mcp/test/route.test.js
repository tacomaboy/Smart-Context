import { test } from 'node:test';
import { strict as assert } from 'node:assert';
import { recommendRoute } from '../src/tools/route.js';
import { DEFAULT_TUNING, applyPreset, sanitizeTuning } from '../src/tuning.js';

const testConfig = {
  defaultOrchestrator: 'claude',
  agents: {
    claude: { id: 'claude', kind: 'agent', adapter: 'claude', group: 'claude', concurrency: 2 },
    codex: { id: 'codex', kind: 'agent', adapter: 'codex', group: 'codex', concurrency: 2 },
    'local-agent': { id: 'local-agent', kind: 'agent', adapter: 'claude-local', group: 'local', concurrency: 1 },
    deepseek: { id: 'deepseek', kind: 'chat', adapter: 'chat', group: 'deepseek', concurrency: 4 },
    'local-chat': { id: 'local-chat', kind: 'chat', adapter: 'chat', group: 'local', concurrency: 1 },
  },
};

test('route excludes disabled agents and chat agents for edit mode', async () => {
  const tuning = sanitizeTuning({
    preset: 'quality',
    quality_bias: 85,
    agents: { codex: { enabled: false, disabled_until: null, note: 'cooldown' } },
    escalation: { use_local_classifier: false },
  });
  const res = await recommendRoute(
    { task: 'implement feature X', mode: 'edit' },
    { config: testConfig, tuning, stats: [], localBusy: false },
  );
  assert.equal(res.recommended.tool, 'delegate');
  assert.deepEqual(res.recommended.agents, ['claude']);
  assert.ok(!res.fallback_order.includes('deepseek'));
  assert.ok(!res.fallback_order.includes('local-chat'));
  assert.ok(res.signals.excluded.some((e) => e.agent === 'codex' && e.reason === 'disabled'));
  assert.equal(res.advisory, true);
});

test('route avoids busy local slot and routes readonly advice to deepseek', async () => {
  const tuning = applyPreset(DEFAULT_TUNING, 'savings');
  const res = await recommendRoute(
    { task: 'draft a quick cover letter paragraph', mode: 'readonly', profile: 'writing' },
    { config: testConfig, tuning, stats: [], localBusy: true, deepseekKey: '' },
  );
  assert.equal(res.recommended.tool, 'delegate');
  assert.deepEqual(res.recommended.agents, ['deepseek']);
  assert.equal(res.signals.local_slot_busy, true);
  assert.equal(res.classification.source, 'deterministic');
});

test('route demotes agent with low recent acceptance rate', async () => {
  const tuning = applyPreset(DEFAULT_TUNING, 'savings');
  tuning.escalation.use_local_classifier = false;
  const stats = [{ agent: 'local-agent', judged: 8, accepted_pct: 25 }];
  const res = await recommendRoute(
    { task: 'fix a small typo in README', mode: 'edit' },
    { config: testConfig, tuning, stats, localBusy: false },
  );
  assert.deepEqual(res.recommended.agents, ['codex']);
  assert.equal(res.fallback_order[res.fallback_order.length - 1], 'local-agent');
  assert.equal(res.signals.demoted.length, 1);
});

test('route uses local-chat classifier when idle & healthy, and falls back deterministically by default', async () => {
  let calledWith = null;
  const tuning = applyPreset(DEFAULT_TUNING, 'balanced');
  const res = await recommendRoute(
    { task: 'should we migrate from REST to gRPC for internal services?' },
    {
      config: testConfig,
      tuning,
      stats: [],
      localBusy: false,
      checkHealth: async () => true,
      classifyFn: async (agentDef) => {
        calledWith = agentDef.id;
        return {
          task_kind: 'decision',
          complexity: 'high',
          stakes: 'high',
          needs_second_opinion: true,
          reason: 'architectural tradeoff',
        };
      },
    },
  );
  assert.equal(calledWith, 'local-chat');
  assert.equal(res.classification.source, 'local-chat');
  assert.equal(res.recommended.tool, 'council');
  assert.equal(res.recommended.rounds, 2);
  assert.ok(res.recommended.agents.length >= 2);

  // When local is busy and classifier_fallback is default ('deterministic'), deepseek is NOT called.
  let dsCalled = false;
  const busyRes = await recommendRoute(
    { task: 'should we migrate from REST to gRPC?' },
    {
      config: testConfig,
      tuning,
      stats: [],
      localBusy: true,
      deepseekKey: 'sk-test',
      classifyFn: async () => { dsCalled = true; return null; },
    },
  );
  assert.equal(dsCalled, false);
  assert.equal(busyRes.classification.source, 'deterministic');
});

test('route uses deepseek classifier fallback when enabled and local is busy or down', async () => {
  const tuning = sanitizeTuning({
    preset: 'balanced',
    escalation: { use_local_classifier: true, classifier_fallback: 'deepseek' },
  });
  let calledWith = null;
  const res = await recommendRoute(
    { task: 'check this diff for race conditions' },
    {
      config: testConfig,
      tuning,
      stats: [],
      localBusy: true,
      deepseekKey: 'sk-test',
      classifyFn: async (agentDef) => {
        calledWith = agentDef.id;
        return {
          task_kind: 'review',
          complexity: 'high',
          stakes: 'high',
          needs_second_opinion: true,
          reason: 'concurrency check',
        };
      },
    },
  );
  assert.equal(calledWith, 'deepseek');
  assert.equal(res.classification.source, 'deepseek');
  assert.equal(res.recommended.tool, 'council');
  assert.equal(res.recommended.deepseek_model, 'deepseek-v4-pro');
});

test('route surfaces resolved deepseek_model and keeps classifier on deepseek-flash', async () => {
  const savings = applyPreset(DEFAULT_TUNING, 'savings');
  savings.escalation.use_local_classifier = false;
  const advRes = await recommendRoute(
    { task: 'draft a quick paragraph', mode: 'readonly', profile: 'writing' },
    { config: testConfig, tuning: savings, stats: [], localBusy: true },
  );
  assert.deepEqual(advRes.recommended.agents, ['deepseek']);
  assert.equal(advRes.recommended.deepseek_model, 'deepseek-flash');

  const balanced = applyPreset(DEFAULT_TUNING, 'balanced');
  balanced.escalation.use_local_classifier = false;
  const balRes = await recommendRoute(
    { task: 'draft a cover letter paragraph', mode: 'readonly', profile: 'writing' },
    { config: testConfig, tuning: balanced, stats: [], localBusy: true },
  );
  assert.deepEqual(balRes.recommended.agents, ['deepseek']);
  assert.equal(balRes.recommended.deepseek_model, 'deepseek-v4-pro');

  // Even if deepseek_model is pinned to Pro, the classifier fallback passes deepseek-flash to chatRun
  const proPinned = sanitizeTuning({
    preset: 'quality',
    deepseek_model: 'deepseek-v4-pro',
    escalation: { use_local_classifier: true, classifier_fallback: 'deepseek' },
  });
  let classifierModel = null;
  await recommendRoute(
    { task: 'check this diff' },
    {
      config: testConfig,
      tuning: proPinned,
      stats: [],
      localBusy: true,
      deepseekKey: 'sk-test',
      chatRun: async (_def, opts) => {
        classifierModel = opts.model;
        return {
          text: JSON.stringify({
            task_kind: 'review',
            complexity: 'high',
            stakes: 'high',
            needs_second_opinion: true,
            reason: 'diff review',
          }),
        };
      },
    },
  );
  assert.equal(classifierModel, 'deepseek-flash');
});

test('route supports deploy classifier fallback and distinct provider selection', async () => {
  const cfgWithDeploy = {
    defaultOrchestrator: 'claude',
    agents: {
      ...testConfig.agents,
      deploy: { id: 'deploy', kind: 'chat', adapter: 'chat', group: 'deploy', concurrency: 4, model: 'zai-org/glm-5.3-flash' },
    },
  };
  const tuning = sanitizeTuning({
    preset: 'balanced',
    escalation: { use_local_classifier: true, classifier_fallback: 'deploy' },
  });
  let calledAgent = null;
  const res = await recommendRoute(
    { task: 'evaluate architecture options for queue' },
    {
      config: cfgWithDeploy,
      tuning,
      stats: [],
      localBusy: true,
      deployKey: 'dep-test',
      classifyFn: async (agentDef) => {
        calledAgent = agentDef.id;
        return {
          task_kind: 'decision',
          complexity: 'high',
          stakes: 'medium',
          needs_second_opinion: true,
          reason: 'design tradeoff',
        };
      },
    },
  );
  assert.equal(calledAgent, 'deploy');
  assert.equal(res.classification.source, 'deploy');
  assert.equal(res.recommended.tool, 'council');
  assert.ok(res.recommended.agents.includes('deploy'));
  assert.ok(res.recommended.agents.includes('deepseek'));
});
