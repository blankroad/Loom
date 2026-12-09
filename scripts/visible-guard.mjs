import { readFileSync } from 'node:fs';

const { tool_input: input } = JSON.parse(readFileSync(0, 'utf8'));
const command = input?.command ?? '';
const buildOrDevice = /^(?:(?:sudo|env)\s+)*(?:[^\s=]+=[^\s]+\s+)*(?:(?:[\w./\\-]*\/)?(?:west\s+(?:build|flash|test)|twister|ninja|make|cmake\s+--build|cargo\s+(?:build|test)|(?:npm|pnpm)\s+run\s+(?:build|flash|test:device)|(?:[\w./\\-]*\/)?smoke-test)(?:\s|$))/i;
const registeredJob = /^(?:(?:sudo|env)\s+)*(?:[^\s=]+=[^\s]+\s+)*node(?:\.exe)?\s+(?:"[^"]*loom-job\.mjs"|'[^']*loom-job\.mjs'|\S*loom-job\.mjs)\s+run(?:\s|$)/i;
// Split ordinary shell command boundaries while retaining quoted script arguments.
const segments = command.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^'";\n&|])+/g) ?? [];
if (segments.some(part => {
  const invocation = part.trim();
  return buildOrDevice.test(invocation) || registeredJob.test(invocation);
})) {
  console.error('Use the visible workspace route in the Herdr or Loom skill for builds, flashes and device tests. Record the pane and outcome.');
  process.exitCode = 2;
}
