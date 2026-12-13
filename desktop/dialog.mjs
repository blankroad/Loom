// Error dialog for failures before the window exists (port in use, server error). Uses the
// platform's own tool so it works without the webview package. Always writes stderr too.
// LOOM_DESKTOP_DIALOG=0 keeps it to stderr (tests, headless use).

import { execFile } from 'node:child_process';

function run(command, args, env) {
  return new Promise(resolve => {
    execFile(command, args, { env, windowsHide: true }, error => resolve(!error || error.code !== 'ENOENT'));
  });
}

export async function showError(message, { title = 'Loom', env = process.env, platform = process.platform } = {}) {
  process.stderr.write('loom: ' + message + '\n');
  if (env.LOOM_DESKTOP_DIALOG === '0') return;
  if (platform === 'darwin') {
    // The text travels as an argument, never inside the script source.
    await run('osascript', [
      '-e', 'on run argv',
      '-e', 'display alert (item 1 of argv) message (item 2 of argv) as critical buttons {"OK"} default button "OK"',
      '-e', 'end run',
      title, message,
    ], env);
    return;
  }
  if (platform === 'win32') {
    const script = 'Add-Type -AssemblyName PresentationFramework;'
      + '[void][System.Windows.MessageBox]::Show($env:LOOM_DIALOG_TEXT, $env:LOOM_DIALOG_TITLE, "OK", "Error")';
    await run('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { ...env, LOOM_DIALOG_TEXT: message, LOOM_DIALOG_TITLE: title });
    return;
  }
  if (await run('zenity', ['--error', '--title', title, '--text', message], env)) return;
  if (await run('kdialog', ['--title', title, '--error', message], env)) return;
  await run('notify-send', [title, message], env);
}
