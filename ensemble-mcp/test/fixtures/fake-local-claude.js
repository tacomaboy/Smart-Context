// Test fixture for localClaudeRun.
// `node --test` picks up *.js in test/, so this is a no-op unless FAKE_OUT or CLI args are given.
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
if (process.env.FAKE_OUT || process.env.FAKE_EDIT || argv.length > 0) {
  const stdin = fs.readFileSync(0, 'utf8');
  const settingsIdx = argv.indexOf('--settings');
  const settings = settingsIdx >= 0 && argv[settingsIdx + 1]
    ? JSON.parse(fs.readFileSync(argv[settingsIdx + 1], 'utf8'))
    : null;
  const mcpIdx = argv.indexOf('--mcp-config');
  const mcpConfig = mcpIdx >= 0 && argv[mcpIdx + 1]
    ? JSON.parse(fs.readFileSync(argv[mcpIdx + 1], 'utf8'))
    : null;

  if (process.env.FAKE_OUT) {
    fs.writeFileSync(process.env.FAKE_OUT, JSON.stringify({
      argv,
      stdin,
      settings,
      mcpConfig,
      env: {
        ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL,
        ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN,
        ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
        hasApiKey: 'ANTHROPIC_API_KEY' in process.env,
        hasClaudeCodeVar: Object.keys(process.env).some((k) => /^CLAUDE_CODE_/i.test(k)),
        ENSEMBLE_DEPTH: process.env.ENSEMBLE_DEPTH,
        ENSEMBLE_PARENT_JOB: process.env.ENSEMBLE_PARENT_JOB,
      },
    }));
  }
  if (process.env.FAKE_EDIT) {
    fs.writeFileSync(path.join(process.cwd(), process.env.FAKE_EDIT), 'edited\n');
  }
  if (process.env.FAKE_EXIT) {
    if (process.env.FAKE_ERROR_JSON) {
      console.log(JSON.stringify({ type: 'result', is_error: true, result: 'model rejected request' }));
    }
    process.exit(Number(process.env.FAKE_EXIT));
  }
  if (process.env.FAKE_IS_ERROR) {
    console.log(JSON.stringify({ type: 'result', is_error: true, result: 'local claude error' }));
    process.exit(0);
  }
  console.log(JSON.stringify({
    type: 'result',
    is_error: false,
    result: 'answer from fake local claude',
    usage: { input_tokens: 10, cache_read_input_tokens: 20, output_tokens: 5 },
  }));
}
