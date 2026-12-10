import { readFileSync } from 'node:fs';

const { tool_input: input, tool_name: tool } = JSON.parse(readFileSync(0, 'utf8'));
const command = input?.command ?? '';
const buildOrDevice = /^(?:(?:sudo|env)\s+)*(?:[^\s=]+=[^\s]+\s+)*(?:(?:[\w./\\-]*\/)?(?:west\s+(?:build|flash|test)|twister|ninja|make|cmake\s+--build|cargo\s+(?:build|test)|(?:npm|pnpm)\s+run\s+(?:build|flash|test:device)|(?:[\w./\\-]*\/)?smoke-test)(?:\s|$))/i;
const registeredJob = /^(?:(?:sudo|env)\s+)*(?:[^\s=]+=[^\s]+\s+)*node(?:\.exe)?\s+(?:"[^"]*loom-job\.mjs"|'[^']*loom-job\.mjs'|\S*loom-job\.mjs)\s+run(?:\s|$)/i;
const agentCommand = /^(?:(?:sudo|env|command)\s+)*(?:[^\s=]+=[^\s]+\s+)*(?:[^\s"']*[/\\])?(codex|claude)(?:\.exe)?(?=\s|$)/i;
// Split ordinary shell command boundaries while retaining quoted script arguments.
const segments = command.match(/(?:'[^']*'|"(?:\\.|[^"\\])*"|\\.|[^'";\n&|])+/g) ?? [];
const invocations = segments.map(part => part.trim());
function headlessWorker(invocation) {
  const agent = agentCommand.exec(invocation);
  if (!agent) return false;
  const tokens = invocation.slice(agent[0].length).match(/'[^']*'|"(?:\\.|[^"\\])*"|[^\s"']+/g) ?? [];
  const args = tokens.map(token => token.replace(/^(["'])(.*)\1$/, '$2'));
  const delimiter = args.indexOf('--');
  const options = delimiter === -1 ? args : args.slice(0, delimiter);
  if (options.includes('--help') || options.includes('-h')) return false;
  if (agent[1].toLowerCase() === 'claude') return options.includes('-p') || options.includes('--print');
  const globalValues = new Set(['-c', '--config', '-m', '--model', '-p', '--profile', '-C', '--cd', '-s', '--sandbox']);
  for (let i = 0; i < options.length; i++) {
    const arg = options[i];
    if (globalValues.has(arg)) { i++; continue; }
    if (!arg.startsWith('-')) return arg === 'exec' || arg === 'review';
  }
  return false;
}
if (['Agent', 'Task', 'spawn_agent'].includes(tool) || invocations.some(headlessWorker)) {
  console.error('Start worker and reviewer agents in a Herdr foreground pane. Run team-preflight.mjs and use Herdr or the configured allocator to assign them.');
  process.exitCode = 2;
} else if (invocations.some(invocation => buildOrDevice.test(invocation) || registeredJob.test(invocation))) {
  console.error('Use the visible workspace route in the Herdr or Loom skill for builds, flashes and device tests. Record the pane and outcome.');
  process.exitCode = 2;
}
