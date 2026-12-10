import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

import { ROOT } from './backend-support.mjs';

function hook(script, input) {
  return spawnSync(process.execPath, ['scripts/' + script], {
    cwd: ROOT, input: JSON.stringify(input), encoding: 'utf8',
  });
}

test('explicit team prompts add the Herdr workflow to the tool context', () => {
  for (const prompt of ['$task-team으로 진행', '리뷰도 /task-team', 'Herdr에서 병렬 검토']) {
    const result = hook('team-prompt.mjs', { prompt });
    assert.equal(result.status, 0);
    const output = JSON.parse(result.stdout).hookSpecificOutput;
    assert.equal(output.hookEventName, 'UserPromptSubmit');
    assert.match(output.additionalContext, /team-preflight/);
    assert.match(output.additionalContext, /pane IDs/);
  }
  assert.equal(hook('team-prompt.mjs', { prompt: 'Show the current UART config.' }).stdout, '');
});

test('headless worker calls and direct device jobs route back to visible Herdr panes', () => {
  for (const tool of ['Agent', 'Task', 'spawn_agent']) {
    const result = hook('visible-guard.mjs', { tool_name: tool });
    assert.equal(result.status, 2, tool);
    assert.match(result.stderr, /Herdr/);
  }
  for (const command of [
    'codex exec "worker prompt"',
    'codex -m gpt-6.2-sol review --uncommitted',
    'claude --model opus --print "worker prompt"',
    'git status && /usr/local/bin/claude -p "worker prompt"',
    'west build',
  ]) {
    const result = hook('visible-guard.mjs', { tool_input: { command } });
    assert.equal(result.status, 2, command);
    assert.match(result.stderr, /Herdr/);
  }
});

test('Herdr assignments, help and ordinary inspection still pass', () => {
  for (const command of [
    'herdr --session loom agent start reviewer --kind claude --pane w1:p2 -- --model opus',
    'herdr --session loom agent prompt reviewer "Review the diff"',
    'node scripts/herdr-run.mjs w1:p2 -- "west build"',
    'codex exec --help',
    'claude --model opus --help',
    'git log --oneline',
    'printf "%s\n" "claude -p is headless"',
  ]) {
    assert.equal(hook('visible-guard.mjs', { tool_input: { command } }).status, 0, command);
  }
});
