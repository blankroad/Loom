// A system notification from the desktop app, for a signal (`loom signal`) that comes while its
// window is not in front. The operating system's own tool shows it: the webviews have no
// notifications of their own everywhere. The text comes from agents, so it goes to the tool as an
// argument or a variable, never as part of a script.

import { spawn } from 'node:child_process';

const APPLESCRIPT = ['on run argv', 'display notification (item 2 of argv) with title (item 1 of argv) sound name "Glass"', 'end run'];

// Windows PowerShell 5, which can use WinRT types; the notification shows under its name.
const TOAST = [
  "$ErrorActionPreference = 'Stop'",
  '[void][Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime]',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  "$lines = $xml.GetElementsByTagName('text')",
  '[void]$lines.Item(0).AppendChild($xml.CreateTextNode($env:LOOM_ALERT_TITLE))',
  '[void]$lines.Item(1).AppendChild($xml.CreateTextNode($env:LOOM_ALERT_BODY))',
  '$toast = New-Object Windows.UI.Notifications.ToastNotification $xml',
  "[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier('{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe').Show($toast)",
].join('; ');

/** What shows { title, body }: { program, args, env }. */
export function alertCommand({ title, body }, platform = process.platform) {
  if (platform === 'darwin') return { program: '/usr/bin/osascript', args: [...APPLESCRIPT.flatMap(line => ['-e', line]), title, body], env: {} };
  if (platform === 'win32') {
    return { program: 'powershell.exe', args: ['-NoProfile', '-NonInteractive', '-Command', TOAST], env: { LOOM_ALERT_TITLE: title, LOOM_ALERT_BODY: body } };
  }
  // Its body is markup for most notification services: the text shows as it is.
  const plain = body.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
  return { program: 'notify-send', args: ['--app-name=Loom', '--', title, plain], env: {} };
}

/** Show it. Without such a tool nothing happens but a line in the log: the window has the notice too. */
export function showAlert(message, { platform = process.platform, run = spawn, log = line => console.log(line) } = {}) {
  const { program, args, env } = alertCommand(message, platform);
  try {
    const child = run(program, args, { env: { ...process.env, ...env }, stdio: 'ignore', windowsHide: true });
    child.on('error', error => log('Loom desktop: no system notification: ' + error.message));
    child.on('exit', code => { if (code) log('Loom desktop: no system notification: ' + program + ' exited with ' + code); });
    child.unref();
  } catch (error) { log('Loom desktop: no system notification: ' + error.message); }
}
