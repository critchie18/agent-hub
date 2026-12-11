// install.sh: after a Node.js update through nvm, older Node folders the installer set up (with their
// outdated copies of Codex, cf and hub) are removed, with the PATH lines the installer wrote for them.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn, spawnSync } from 'node:child_process';

const repo = fileURLToPath(new URL('../', import.meta.url));
const linux = process.platform === 'linux';
const names = ['remove_old_nvm_nodes', 'node_globals', 'old_nvm_nodes', 'pids_using', 'forget_nvm_path_lines', 'drop_old_nvm_from_path'];

// The functions themselves, cut from install.sh, with stand-ins for nvm and the installer's messages.
function harness(home, nvmDir, body) {
  const source = fs.readFileSync(path.join(repo, 'install.sh'), 'utf8');
  const fns = names.map(name => {
    const m = source.match(new RegExp(`^${name}\\(\\) \\{[\\s\\S]*?^\\}$`, 'm'));
    assert.ok(m, `install.sh has no ${name}()`);
    return m[0];
  }).join('\n');
  const script = `set -uo pipefail
HOME=${JSON.stringify(home)} NVM_DIR=${JSON.stringify(nvmDir)}
warn() { printf 'WARN %s\\n' "$1"; }
note() { printf 'NOTE %s\\n' "$1"; }
nvm() { case "$1" in version) echo v2.0.0 ;; uninstall) rm -rf "$NVM_DIR/versions/node/$2" ;; esac; }
${fns}
${body}`;
  // From a file: with bash -c, the script text (which names the folders) would be this shell's
  // command line, and the shell would count as a program running from the old folder.
  const file = path.join(home, '..', 'harness.sh');
  fs.writeFileSync(file, script);
  return spawnSync('/bin/bash', [file], { encoding: 'utf8', timeout: 30000 });
}

function node(nvmDir, version, globals) {
  const dir = path.join(nvmDir, 'versions', 'node', version);
  fs.mkdirSync(path.join(dir, 'bin'), { recursive: true });
  for (const g of globals) fs.mkdirSync(path.join(dir, 'lib', 'node_modules', g), { recursive: true });
  return dir;
}

test('install.sh removes older nvm Node folders the installer set up, and their PATH lines', { skip: !linux }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hub node '));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const nvmDir = path.join(home, '.nvm');
  fs.mkdirSync(home, { recursive: true });
  const old = node(nvmDir, 'v1.0.0', ['npm', 'agent-hub', '@openai/codex', 'cf']);
  const current = node(nvmDir, 'v2.0.0', ['npm', 'agent-hub', '@openai/codex', 'cf']);
  const mine = node(nvmDir, 'v0.9.0', ['npm', 'typescript']); // the person's own, without the hub package
  const line = dir => `export PATH="${dir}/bin:$PATH"`;
  const bashrc = path.join(home, '.bashrc');
  const before = [
    '# my settings', 'alias ll="ls -l"',
    '', '# Added by the Agent Hub installer', line(old),
    '', '# Added by the Agent Hub installer', 'export PATH="$HOME/.local/bin:$PATH"',
    '', '# Added by the Agent Hub installer', line(current),
    line(mine), // written by the person, not the installer
    '', '# Added by the Agent Hub installer', line(old),
  ].join('\n') + '\n';
  fs.writeFileSync(bashrc, before, { mode: 0o640 });
  const after = [
    '# my settings', 'alias ll="ls -l"',
    '', '# Added by the Agent Hub installer', 'export PATH="$HOME/.local/bin:$PATH"',
    '', '# Added by the Agent Hub installer', line(current),
    line(mine),
  ].join('\n') + '\n';

  // A program still running from the old folder: it stays, the step fails and says so.
  fs.copyFileSync('/bin/sleep', path.join(old, 'bin', 'sleep'));
  const busy = spawn(path.join(old, 'bin', 'sleep'), ['30'], { stdio: 'ignore' });
  t.after(() => busy.kill());
  await new Promise(resolve => setTimeout(resolve, 200));
  const path0 = `${old}/bin:${current}/bin:/usr/bin:/bin`;
  let r = harness(home, nvmDir, `PATH=${JSON.stringify(path0)}; remove_old_nvm_nodes; echo "rc=$?"; echo "PATH=$PATH"`);
  assert.match(r.stdout, /rc=1/, r.stdout + r.stderr);
  assert.match(r.stdout, new RegExp(`WARN The older Node.js v1.0.0 .*process ${busy.pid}\\)`), r.stdout);
  assert.ok(fs.existsSync(old), 'a folder in use must not be removed');
  assert.equal(fs.readFileSync(bashrc, 'utf8'), after, 'PATH lines for older folders go even while one is in use');
  assert.equal(fs.statSync(bashrc).mode & 0o777, 0o640);
  assert.match(r.stdout, new RegExp(`PATH=${current}/bin:/usr/bin:/bin\\n`), 'this run stops using the older folder');

  busy.kill();
  await new Promise(resolve => busy.once('exit', resolve));
  r = harness(home, nvmDir, `PATH=${JSON.stringify(path0)}; remove_old_nvm_nodes; echo "rc=$?"`);
  assert.match(r.stdout, /rc=0/, r.stdout + r.stderr);
  assert.match(r.stdout, /NOTE Removing the older Node.js v1.0.0 and the outdated tools in it \(@openai\/codex, agent-hub, cf\)\./);
  assert.ok(!fs.existsSync(old), 'the older folder is removed');
  assert.ok(fs.existsSync(current) && fs.existsSync(mine), 'the current folder and the person\'s own stay');
  assert.equal(fs.readFileSync(bashrc, 'utf8'), after);

  // Nothing left to do: no messages, nothing changed.
  r = harness(home, nvmDir, `PATH=${JSON.stringify(`${current}/bin:/usr/bin`)}; remove_old_nvm_nodes; echo "rc=$?"`);
  assert.equal(r.stdout, 'rc=0\n', r.stdout + r.stderr);
});
