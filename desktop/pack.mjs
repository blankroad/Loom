#!/usr/bin/env node
// Package the desktop app for the current platform: node desktop/pack.mjs (npm run app:pack)
//
//   macOS          dist/Loom.app  (Contents/MacOS/Loom launcher + node, Resources/app)
//   Linux/Windows  dist/Loom-<platform>-<arch>/ folder with a launcher (not verified on those hosts)
//
// Options:
//   --system-node  bundle no Node runtime; the launcher uses Node 22+ from the login shell's PATH
//   --node PATH    bundle this node binary instead of the current one
//   --out DIR      output directory (default dist)
//
// By default the current node binary is copied. A Node build that links shared libraries outside
// the OS (Homebrew, distribution packages) cannot run on its own, so the official build of the
// same version is downloaded from nodejs.org instead and checked against its SHASUMS256.txt.
// Only production dependencies installed for this platform are copied; native prebuilds for
// other platforms and build sources are left out. Signing and notarization are out of scope.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const platform = process.platform;
const arch = process.arch;

function parseArgs(argv) {
  const options = { systemNode: false, node: null, out: join(root, 'dist') };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--system-node') options.systemNode = true;
    else if (arg === '--node') options.node = argv[++i];
    else if (arg === '--out') options.out = argv[++i];
    else if (arg === '--help' || arg === '-h') { console.log('usage: node desktop/pack.mjs [--system-node | --node PATH] [--out DIR]'); process.exit(0); }
    else throw new Error('unknown option ' + arg);
  }
  if (options.systemNode && options.node) throw new Error('--system-node and --node are exclusive');
  return options;
}

// ── Node runtime ────────────────────────────────────────────────────────────

/** Shared libraries a node binary needs from outside the operating system, if any. */
export function foreignLibraries(binary, os = platform) {
  try {
    if (os === 'darwin') {
      return execFileSync('otool', ['-L', binary], { encoding: 'utf8' }).split('\n').slice(1)
        .map(line => line.trim().split(' (')[0]).filter(Boolean)
        .filter(lib => !lib.startsWith('/usr/lib/') && !lib.startsWith('/System/'));
    }
    if (os === 'linux') {
      return execFileSync('ldd', [binary], { encoding: 'utf8' }).split('\n')
        .map(line => line.trim().split(' ')[0]).filter(lib => /^lib(node|uv|ssl|crypto|icu|nghttp|cares|brotli)/.test(lib));
    }
  } catch { /* tool missing: assume a self-contained official build */ }
  return [];
}

function nodeDistName(version) {
  const os = platform === 'win32' ? 'win' : platform;
  return 'node-' + version + '-' + os + '-' + arch;
}

async function download(url) {
  const response = await fetch(url);
  if (!response.ok) throw new Error('download failed: ' + url + ' (' + response.status + ')');
  return Buffer.from(await response.arrayBuffer());
}

async function officialNode(version, cacheDir) {
  if (platform === 'win32') throw new Error('download a Node zip from nodejs.org and pass --node PATH\\node.exe');
  const name = nodeDistName(version);
  const binary = join(cacheDir, name, 'bin', 'node');
  if (existsSync(binary)) return binary;
  mkdirSync(cacheDir, { recursive: true });
  const base = 'https://nodejs.org/dist/' + version + '/';
  console.log('pack: downloading ' + base + name + '.tar.gz');
  const sums = (await download(base + 'SHASUMS256.txt')).toString('utf8');
  const expected = sums.split('\n').map(line => line.trim().split(/\s+/)).find(([, file]) => file === name + '.tar.gz')?.[0];
  if (!expected) throw new Error('no checksum for ' + name + '.tar.gz');
  const archive = await download(base + name + '.tar.gz');
  const actual = createHash('sha256').update(archive).digest('hex');
  if (actual !== expected) throw new Error('checksum mismatch for ' + name + '.tar.gz');
  const archivePath = join(cacheDir, name + '.tar.gz');
  writeFileSync(archivePath, archive);
  execFileSync('tar', ['-xzf', archivePath, '-C', cacheDir, name + '/bin/node', name + '/LICENSE']);
  rmSync(archivePath, { force: true });
  return binary;
}

async function resolveNode(options) {
  if (options.systemNode) return null;
  if (options.node) {
    const foreign = foreignLibraries(options.node);
    if (foreign.length) throw new Error(options.node + ' links ' + foreign[0] + ' and cannot run on its own');
    return options.node;
  }
  const foreign = foreignLibraries(process.execPath);
  if (!foreign.length) return process.execPath;
  console.log('pack: ' + process.execPath + ' links ' + foreign.length + ' shared libraries outside the OS (' + basename(foreign[0]) + ', ...)');
  return officialNode(process.version, join(options.out, '.cache'));
}

// ── Application files ───────────────────────────────────────────────────────

/** Production dependencies as installed, relative to the project root. */
function productionPackages() {
  let output;
  try {
    output = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8', shell: platform === 'win32' });
  } catch (error) {
    output = error.stdout ?? ''; // npm ls exits non-zero for extraneous packages but still lists the tree
  }
  return output.split('\n').map(line => line.trim()).filter(Boolean)
    .map(line => relative(root, line)).filter(path => path.startsWith('node_modules' + sep));
}

// Top-level package folders never needed at run time, and source folders dropped when the
// package ships built output next to them.
const ALWAYS_DROPPED = new Set(['test', 'tests', 'docs', 'examples', 'benchmark', '.github']);
const SOURCE_DIRS = new Set(['src', 'deps', 'third_party', 'typings', 'scripts']);

/** Keep a prebuild directory only if it is for this platform and architecture. */
export function prebuildMatches(name, os = platform, cpu = arch) {
  const [prebuildOs, ...rest] = name.split('-');
  if (prebuildOs !== os) return false;
  const arches = rest.join('-').split('+');
  return arches.includes(cpu);
}

/** Filter for files under one package directory. */
export function packageFileFilter(packageDir) {
  const hasBuildOutput = ['lib', 'dist', 'build', 'prebuilds'].some(dir => existsSync(join(packageDir, dir)));
  return path => {
    const rel = relative(packageDir, path);
    if (rel === '') return true;
    const parts = rel.split(sep);
    if (parts[0] === 'node_modules') return false; // nested packages are copied on their own
    if (parts.length === 1 && statSync(path).isDirectory()
      && (ALWAYS_DROPPED.has(parts[0]) || (hasBuildOutput && SOURCE_DIRS.has(parts[0])))) return false;
    const prebuilds = parts.indexOf('prebuilds');
    if (prebuilds >= 0 && parts.length > prebuilds + 1 && !prebuildMatches(parts[prebuilds + 1])) return false;
    if (/\.(map|ts|tsbuildinfo|md|markdown|gyp|gypi|cc|cpp|h|hpp|c|o|obj)$/.test(rel)) {
      return /^(LICENSE|LICENCE|COPYING|NOTICE)/i.test(basename(rel)); // keep notices, drop sources and docs
    }
    return true;
  };
}

/**
 * The application's own files, as [path relative to the project root, copy filter or null].
 * The loom skill goes along at the same relative path, so `loom install` from the app can link it
 * and its links to ../../../README.md still resolve inside the app.
 */
export function appSources(from = root) {
  const desktopFiles = path => {
    const rel = relative(join(from, 'desktop'), path);
    if (rel === 'pack.mjs') return false;
    return !rel.startsWith('icon' + sep) || rel === join('icon', 'loom-256.png');
  };
  return [
    ['src', null],
    ['web', path => !relative(join(from, 'web'), path).startsWith('test')],
    ['desktop', desktopFiles],
    [join('.agents', 'skills', 'loom'), null],
    ['LICENSE', null],
    ['README.md', null],
  ];
}

/**
 * packed.json at the app root marks a packaged app: desktop/main.mjs then runs `loom install` on
 * the first start, and `loom up` starts `launcher` (relative to the app root) first.
 */
export function packedManifest(os = platform) {
  const launcher = os === 'darwin' ? join('..', '..', '..') // Loom.app from Loom.app/Contents/Resources/app
    : os === 'win32' ? join('..', 'Loom.cmd') : join('..', 'loom-app');
  return { platform: os, launcher };
}

function copyApp(appDir) {
  mkdirSync(appDir, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  delete pkg.scripts; delete pkg.devDependencies;
  writeFileSync(join(appDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
  for (const [rel, filter] of appSources()) {
    if (!existsSync(join(root, rel))) continue;
    cpSync(join(root, rel), join(appDir, rel), { recursive: true, ...(filter ? { filter } : {}) });
  }
  for (const rel of productionPackages()) {
    const from = join(root, rel);
    cpSync(from, join(appDir, rel), { recursive: true, filter: packageFileFilter(from) });
  }
  writeFileSync(join(appDir, 'packed.json'), JSON.stringify(packedManifest()) + '\n');
}

// ── Launchers ───────────────────────────────────────────────────────────────

const POSIX_LAUNCHER = String.raw`#!/bin/sh
# Loom desktop launcher. Starts desktop/main.mjs with the bundled Node runtime, or with
# Node 22+ from the login shell when the bundle was made with --system-node.
here=$(cd "$(dirname "$0")" && pwd -P)
app="$here/@APP@"
if [ -x "$here/node" ]; then exec "$here/node" "$app/desktop/main.mjs" "$@"; fi
node=$(command -v node 2>/dev/null)
if [ -z "$node" ] && [ -n "$SHELL" ]; then
  node=$("$SHELL" -ilc 'command -v node' </dev/null 2>/dev/null | tail -n 1)
fi
if [ -z "$node" ] || ! "$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 22 ? 0 : 1)' 2>/dev/null; then
  message="Loom needs Node.js 22 or later on the PATH of your login shell."
  if command -v osascript >/dev/null 2>&1; then
    osascript -e 'on run argv' -e 'display alert "Loom" message (item 1 of argv) as critical' -e 'end run' "$message" >/dev/null 2>&1
  elif command -v zenity >/dev/null 2>&1; then zenity --error --title Loom --text "$message"
  fi
  echo "loom: $message" >&2
  exit 1
fi
exec "$node" "$app/desktop/main.mjs" "$@"
`;

const WINDOWS_LAUNCHER = `@echo off\r
rem Loom desktop launcher (not verified on Windows).\r
set "HERE=%~dp0"\r
if exist "%HERE%node.exe" (\r
  start "" /b "%HERE%node.exe" "%HERE%app\\desktop\\main.mjs" %*\r
) else (\r
  start "" /b node "%HERE%app\\desktop\\main.mjs" %*\r
)\r
`;

function infoPlist(version) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleName</key><string>Loom</string>
  <key>CFBundleDisplayName</key><string>Loom</string>
  <key>CFBundleIdentifier</key><string>local.loom.workspace</string>
  <key>CFBundleExecutable</key><string>Loom</string>
  <key>CFBundlePackageType</key><string>APPL</string>
  <key>CFBundleShortVersionString</key><string>${version}</string>
  <key>CFBundleVersion</key><string>${version}</string>
  <key>LSMinimumSystemVersion</key><string>10.15</string>
  <key>LSApplicationCategoryType</key><string>public.app-category.developer-tools</string>
  <key>CFBundleIconFile</key><string>loom</string>
  <key>NSHighResolutionCapable</key><true/>
</dict>
</plist>
`;
}

function dirSize(path) {
  const stat = statSync(path);
  if (!stat.isDirectory()) return stat.size;
  return readdirSync(path).reduce((sum, name) => sum + dirSize(join(path, name)), 0);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  const version = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version;
  if (!existsSync(join(root, 'node_modules', '@webviewjs', 'webview'))) {
    throw new Error('@webviewjs/webview is not installed; run npm install with optional dependencies first');
  }
  const node = await resolveNode(options);
  let bundle;
  let nodeTarget;
  let appDir;
  if (platform === 'darwin') {
    bundle = join(options.out, 'Loom.app');
    rmSync(bundle, { recursive: true, force: true });
    const contents = join(bundle, 'Contents');
    mkdirSync(join(contents, 'MacOS'), { recursive: true });
    appDir = join(contents, 'Resources', 'app');
    writeFileSync(join(contents, 'Info.plist'), infoPlist(version));
    writeFileSync(join(contents, 'MacOS', 'Loom'), POSIX_LAUNCHER.replace('@APP@', '../Resources/app'));
    chmodSync(join(contents, 'MacOS', 'Loom'), 0o755);
    cpSync(join(root, 'desktop', 'icon', 'loom.icns'), join(contents, 'Resources', 'loom.icns'));
    // Inside Contents/MacOS the window process is recognised as part of Loom.app (name, Dock).
    nodeTarget = join(contents, 'MacOS', 'node');
  } else {
    bundle = join(options.out, 'Loom-' + platform + '-' + arch);
    rmSync(bundle, { recursive: true, force: true });
    mkdirSync(bundle, { recursive: true });
    appDir = join(bundle, 'app');
    if (platform === 'win32') {
      writeFileSync(join(bundle, 'Loom.cmd'), WINDOWS_LAUNCHER);
      cpSync(join(root, 'desktop', 'icon', 'loom.ico'), join(bundle, 'loom.ico'));
      nodeTarget = join(bundle, 'node.exe');
    } else {
      writeFileSync(join(bundle, 'loom-app'), POSIX_LAUNCHER.replace('@APP@', 'app'));
      chmodSync(join(bundle, 'loom-app'), 0o755);
      cpSync(join(root, 'desktop', 'icon', 'loom-256.png'), join(bundle, 'loom.png'));
      nodeTarget = join(bundle, 'node');
    }
  }
  copyApp(appDir);
  if (node) {
    cpSync(node, nodeTarget);
    chmodSync(nodeTarget, 0o755);
  }
  const mb = bytes => (bytes / 1048576).toFixed(1) + ' MB';
  console.log('pack: ' + bundle);
  console.log('pack: total ' + mb(dirSize(bundle)) + ', app files ' + mb(dirSize(appDir))
    + (node ? ', node ' + mb(statSync(nodeTarget).size) + ' (' + node + ')' : ', system Node'));
}

const invoked = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (invoked) {
  main().catch(error => {
    console.error('pack: ' + error.message);
    process.exit(1);
  });
}
