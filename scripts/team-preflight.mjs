import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolve, sep } from 'node:path';

const [flag, selected, ...rest] = process.argv.slice(2);
const session = flag === '--session' ? selected : process.env.HERDR_SESSION;
const root = resolve(fileURLToPath(new URL('..', import.meta.url)));
const withinProject = cwd => {
  if (!cwd) return false;
  const directory = resolve(cwd);
  return directory === root || directory.startsWith(root + sep);
};

function run(...args) {
  return JSON.parse(execFileSync('herdr', ['--session', session, ...args], {
    encoding: 'utf8', timeout: 5000, stdio: ['ignore', 'pipe', 'pipe'],
  }));
}

try {
  if (flag === '--help' && !selected) {
    console.log('Usage: node scripts/team-preflight.mjs [--session NAME]');
  } else {
    if (rest.length || (flag && flag !== '--session') || !/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(session ?? '')) {
      throw new Error('Choose the named project session with --session NAME');
    }
    const server = run('status', 'server', '--json');
    if (!server.running || !server.compatible) throw new Error('Herdr server is not ready for ' + session);
    const { agents } = run('agent', 'list').result;
    const workers = agents.filter(agent => agent.name && withinProject(agent.foreground_cwd ?? agent.cwd))
      .map(agent => ({ name: agent.name, pane: agent.pane_id, status: agent.agent_status, ready: agent.interactive_ready === true }));
    if (!workers.length && !flag) throw new Error('Current Herdr session has no named project worker; choose the project session with --session NAME');
    console.log(JSON.stringify({ session, workers }, null, 2));
  }
} catch (error) {
  console.error('Herdr preflight: ' + error.message.split('\n')[0]);
  process.exitCode = 1;
}
