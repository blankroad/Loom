import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';

const args = process.argv.slice(2);
const session = args[0] === '--session' ? args.splice(0, 2)[1] : undefined;
const [pane, separator, command] = args;

function herdr(...commandArgs) {
  return execFileSync('herdr', [...(session ? ['--session', session] : []), ...commandArgs], {
    encoding: 'utf8', timeout: 610_000,
  });
}

function result(...commandArgs) {
  const data = JSON.parse(herdr(...commandArgs));
  if (!data.result) throw new Error(data.error?.message ?? 'Herdr returned no result');
  return data.result;
}

function shellQuote(text) {
  return "'" + text.replaceAll("'", "'\\''") + "'";
}

try {
  if (process.env.HERDR_ENV !== '1') throw new Error('Run from a Herdr session');
  if (!pane || separator !== '--' || !command?.trim() || args.length !== 3) {
    throw new Error("Usage: node scripts/herdr-run.mjs [--session NAME] PANE_ID -- 'COMMAND'");
  }
  if (/(?<![&>])&(?![&>])|\b(?:nohup|disown|setsid)\b/.test(command)) {
    throw new Error('The command must stay in the pane foreground');
  }
  if (pane === process.env.HERDR_PANE_ID && (!session || session === process.env.HERDR_SESSION)) {
    throw new Error('Use a dedicated sibling shell pane');
  }
  const { process_info: processInfo } = result('pane', 'process-info', '--pane', pane);
  const foreground = processInfo.foreground_processes ?? [];
  if (foreground.length !== 1 || foreground[0].pid !== processInfo.shell_pid
    || !/^(?:ba|z|da)?sh$/.test(foreground[0].name)) {
    throw new Error('The target pane must be at an idle POSIX shell prompt');
  }
  const marker = 'LOOM_EXIT_' + randomBytes(9).toString('hex');
  const pattern = '^' + marker + '=([0-9]+)$';
  const pipeline = /(?<!\|)\|(?!\|)/.test(command);
  const failPipeline = pipeline ? ' else echo "Pipelines require a shell with pipefail" >&2; exit 2;' : '';
  const wrapped = "( if (set -o pipefail) 2>/dev/null; then set -o pipefail;" + failPipeline
    + " fi; eval " + shellQuote(command) + " ); printf '\\n" + marker + "=%s\\n' \"$?\"";
  herdr('pane', 'run', pane, wrapped);
  herdr('pane', 'wait-output', pane, '--regex', pattern, '--timeout', '600000');
  const output = herdr('pane', 'read', pane, '--source', 'recent-unwrapped', '--lines', '80');
  const receipt = output.match(new RegExp(pattern, 'm'));
  if (!receipt) throw new Error('Exit receipt unavailable. Inspect the pane before retrying.');
  console.log(JSON.stringify({ pane, exitCode: Number(receipt[1]), receipt: marker }));
  process.exitCode = Number(receipt[1]);
} catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
