import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, spawnSync } from 'node:child_process';

const repo = fileURLToPath(new URL('../', import.meta.url));
const tools = JSON.parse(fs.readFileSync(path.join(repo, 'tools.json'), 'utf8')).tools;
const windows = process.platform === 'win32';
const platform = windows ? 'windows' : 'linux';
const grokTool = tools.find(tool => tool.name === 'grok');
const url = `https://x.ai/cli/unified/install.${windows ? 'ps1' : 'sh'}`;
const powerShell = windows && path.join(process.env.SystemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');

const bashGrok = `#!/bin/bash
printf '%s\\n' "$*" >> "$FIXTURE_CALLS"
case "$1" in
  --version) cat "$GROK_HOME/version";;
  update) printf '%s\\n' "$FIXTURE_UPDATE" > "$GROK_HOME/version";;
  models)
    case "$FIXTURE_SIGNIN" in
      out) echo 'Not authenticated. Run grok login.' >&2; exit 1;;
      unknown) exit 2;;
      *) echo 'grok-build';;
    esac;;
  *) exit 99;;
esac
`;
const bashVendor = `
case "$FIXTURE_INSTALL" in fail) exit 23;; noop) exit 0;; esac
mkdir -p "$GROK_HOME/bin" "$GROK_HOME/downloads"
cp "$FIXTURE_BINARY" "$GROK_HOME/downloads/agent-host-fixture"
ln -sfn ../downloads/agent-host-fixture "$GROK_HOME/bin/agent-host"
ln -sfn agent-host "$GROK_HOME/bin/grok"
printf '2.0.13\\n' > "$GROK_HOME/version"
printf '[cli]\\nchannel = "unified"\\n[cli.channels.unified]\\n' > "$GROK_HOME/config.toml"
if [ "$FIXTURE_INSTALL" = shadow ]; then cp "$FIXTURE_BINARY" "$FIXTURE_PATH/grok"; fi
`;
const psVendor = `
$ErrorActionPreference = 'Stop'
if (-not $PSCommandPath) { exit 99 }
Set-Content -LiteralPath $env:FIXTURE_TEMP_SCRIPT -Value $PSCommandPath
if ($env:FIXTURE_INSTALL -eq 'fail') { exit 23 }
if ($env:FIXTURE_INSTALL -eq 'noop') { exit 0 }
$bin = Join-Path $env:GROK_HOME 'bin'
New-Item -ItemType Directory -Force -Path $bin | Out-Null
Copy-Item $env:FIXTURE_BINARY (Join-Path $bin 'grok.exe') -Force
Copy-Item $env:FIXTURE_BINARY (Join-Path $bin 'agent-host.exe') -Force
Set-Content (Join-Path $bin 'agent-host.version') '2.0.13'
Set-Content (Join-Path $env:GROK_HOME 'version') '2.0.13'
Set-Content (Join-Path $env:GROK_HOME 'config.toml') @('[cli]', 'channel = "unified"', '[cli.channels.unified]')
Set-Content (Join-Path $env:GROK_HOME 'channel-switch.json') '{"binary":"agent-host","channel":"unified"}'
if ($env:FIXTURE_INSTALL -eq 'shadow') {
    Copy-Item $env:FIXTURE_BINARY (Join-Path $env:FIXTURE_PATH 'grok.exe') -Force
}
exit 0
`;
const psHarness = `
$ErrorActionPreference = 'Stop'
$env:Path = $env:FIXTURE_PATH
$env:PSModulePath = Join-Path $PSHOME 'Modules'
$global:LASTEXITCODE = 0
function Invoke-WebRequest {
    [CmdletBinding()]
    param([switch]$UseBasicParsing, [string]$Uri, [string]$OutFile)
    Add-Content -LiteralPath $env:FIXTURE_CALLS -Value $Uri
    if ($Uri -ne '${url}') { throw "Unexpected download $Uri" }
    Copy-Item -LiteralPath $env:FIXTURE_VENDOR -Destination $OutFile
}
& $env:FIXTURE_INSTALLER @args
`;

// Use a native fixture so command discovery, exit codes and redirected streams behave like grok.exe.
const fixtureSource = `
using System;
using System.IO;
public static class Fixture {
    public static int Main(string[] args) {
        string home = Environment.GetEnvironmentVariable("GROK_HOME");
        string mode = args.Length > 0 ? args[0] : "later tool";
        string calls = Environment.GetEnvironmentVariable("FIXTURE_CALLS");
        if (mode == "list" || mode == "install" || mode == "upgrade") {
            File.AppendAllText(calls, "later tool\\n");
            return 0;
        }
        File.AppendAllText(calls, mode + "\\n");
        string file = Path.Combine(home, "version");
        switch (mode) {
            case "--version": Console.WriteLine(File.ReadAllText(file).Trim()); return 0;
            case "update":
                string version = Environment.GetEnvironmentVariable("FIXTURE_UPDATE");
                File.WriteAllText(file, version);
                File.WriteAllText(Path.Combine(home, "bin", "agent-host.version"), version);
                return 0;
            case "models":
                string status = Environment.GetEnvironmentVariable("FIXTURE_SIGNIN");
                if (status == "out") { Console.Error.WriteLine("Not authenticated. Run grok login."); return 1; }
                if (status == "unknown") return 2;
                Console.WriteLine("grok-build"); return 0;
            default: return 99;
        }
    }
}
`;

function createFixture(root, nativeBinary) {
  const home = path.join(root, 'Grok home');
  const bin = path.join(home, 'bin');
  const downloads = path.join(home, 'downloads');
  const commands = path.join(root, 'commands');
  const vendor = path.join(root, windows ? 'vendor.ps1' : 'vendor.sh');
  const catalog = path.join(root, 'catalog.json');
  const calls = path.join(root, 'calls');
  const tempScript = path.join(root, 'temp-script-path');
  const binary = path.join(root, windows ? 'fake.exe' : 'fake');
  const version = path.join(home, 'version');
  const config = path.join(home, 'config.toml');
  const auth = path.join(home, 'auth.json');
  const launcher = path.join(bin, windows ? 'grok.exe' : 'grok');
  for (const dir of [bin, downloads, commands]) fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(auth, 'fixture credential');
  fs.writeFileSync(calls, '');
  fs.writeFileSync(vendor, windows ? psVendor : bashVendor);
  const setCatalog = (script = grokTool[platform].script) => fs.writeFileSync(catalog, JSON.stringify({
    tools: [
      { ...grokTool, [platform]: { ...grokTool[platform], script } },
      { name: 'later', [platform]: windows ? { winget: 'Fixture.Later' } : { script: 'https://fixture.invalid/later' } },
    ],
  }));
  setCatalog();
  if (windows) {
    fs.copyFileSync(nativeBinary, binary);
    fs.copyFileSync(nativeBinary, path.join(commands, 'winget.exe'));
  } else {
    for (const cmd of ['awk', 'bash', 'cat', 'cp', 'date', 'dirname', 'grep', 'head', 'id', 'jq', 'ln',
      'ls', 'mkdir', 'readlink', 'rm', 'sed', 'sleep', 'sort', 'tail', 'tee', 'timeout', 'tr', 'uname']) {
      const installed = spawnSync('/bin/sh', ['-c', 'command -v "$1"', 'sh', cmd], { encoding: 'utf8' });
      assert.equal(installed.status, 0, `Fixture needs ${cmd}`);
      fs.symlinkSync(installed.stdout.trim(), path.join(commands, cmd));
    }
    fs.writeFileSync(binary, bashGrok, { mode: 0o755 });
    fs.writeFileSync(path.join(commands, 'curl'), `#!/bin/bash
printf '%s\\n' "$2" >> "$FIXTURE_CALLS"
case "$2" in
  '${url}') cat "$FIXTURE_VENDOR";;
  'https://fixture.invalid/later') printf 'echo "later tool" >> "$FIXTURE_CALLS"\\n';;
  *) exit 99;;
esac
`, { mode: 0o755 });
  }

  const seed = (channel, rev = channel ? '2.0.13' : '1.0.104') => {
    fs.writeFileSync(version, rev);
    if (channel) fs.writeFileSync(config, `[cli]\nchannel = "${channel}"\n[cli.channels.${channel}]\n`);
    if (windows && channel) {
      fs.copyFileSync(binary, launcher);
      fs.copyFileSync(binary, path.join(bin, 'agent-host.exe'));
      fs.writeFileSync(path.join(bin, 'agent-host.version'), rev);
      fs.writeFileSync(path.join(home, 'channel-switch.json'), JSON.stringify({ binary: 'agent-host', channel }));
    } else if (windows) {
      const legacy = path.join(downloads, 'grok-windows-x64.exe');
      fs.copyFileSync(binary, legacy);
      fs.copyFileSync(legacy, launcher);
    } else {
      const name = channel ? 'agent-host-fixture' : 'grok-linux-x86_64';
      fs.copyFileSync(binary, path.join(downloads, name));
      if (channel) fs.symlinkSync(`../downloads/${name}`, path.join(bin, 'agent-host'));
      fs.symlinkSync(channel ? 'agent-host' : `../downloads/${name}`, launcher);
    }
  };
  const run = async ({ args = [], install = '', signin = '', skipLogin = '1', update = '2.0.14', failure = false } = {}) => {
    fs.writeFileSync(calls, '');
    const env = {
      ...(windows ? {
        SystemRoot: process.env.SystemRoot, WINDIR: process.env.SystemRoot,
        SystemDrive: process.env.SystemDrive, ComSpec: process.env.ComSpec, PATHEXT: '.EXE',
        ProgramFiles: process.env.ProgramFiles, ProgramData: process.env.ProgramData,
        APPDATA: root, LOCALAPPDATA: root,
      } : {}),
      HOME: root, USERPROFILE: root, TEMP: root, TMP: root,
      PATH: windows ? process.env.Path : commands, GROK_HOME: home,
      AGENT_HUB_HOME: path.join(root, 'hub'), AGENT_HUB_DIR: root, AGENT_HUB_CATALOG: catalog,
      AGENT_HUB_ALLOW_ROOT: '1', AGENT_HUB_STRICT: '1', AGENT_HUB_SKIP_LOGIN: skipLogin, AGENT_HUB_PROCESS_ONLY: '1',
      FIXTURE_PATH: commands, FIXTURE_BINARY: binary, FIXTURE_CALLS: calls, FIXTURE_VENDOR: vendor,
      FIXTURE_INSTALL: install, FIXTURE_SIGNIN: signin, FIXTURE_UPDATE: update, FIXTURE_TEMP_SCRIPT: tempScript,
      FIXTURE_INSTALLER: path.join(repo, 'install.ps1'),
    };
    const harness = path.join(root, 'harness.ps1');
    if (windows) fs.writeFileSync(harness, psHarness);
    const executable = windows ? powerShell : '/bin/bash';
    const invocationArgs = windows
      ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', harness, ...args]
      : [path.join(repo, 'install.sh'), ...args];
    const { error, stdout, stderr } = await new Promise(resolve => {
      const child = execFile(executable, invocationArgs, {
        cwd: root, env, encoding: 'utf8', timeout: windows ? 180000 : 45000, windowsHide: true,
      }, (error, stdout, stderr) => resolve({ error, stdout, stderr }));
      child.stdin.end();
    });
    const output = stdout + stderr;
    assert.ok(!error || (Number.isInteger(error.code) && !error.killed), `${error}\n${output}`);
    assert.equal(error?.code ?? 0, failure ? 1 : 0, output);
    assert.match(output, /later\s+OK/);
    const invocation = fs.readFileSync(calls, 'utf8').trim().split(/\r?\n/);
    assert.ok(invocation.includes('later tool'), output);
    assert.ok(!invocation.some(line => /\/cli\/install\.|^(login|logout)\b/.test(line)), invocation.join('\n'));
    assert.equal(fs.readFileSync(auth, 'utf8'), 'fixture credential');
    if (fs.existsSync(tempScript)) {
      assert.ok(!fs.existsSync(fs.readFileSync(tempScript, 'utf8').trim()), 'temporary vendor script was left behind');
    }
    return { output, invocation };
  };
  const shadow = () => fs.copyFileSync(binary, path.join(commands, windows ? 'grok.exe' : 'grok'));
  return { seed, run, shadow, setCatalog, version, config };
}

test('Grok installer dispatch', {
  skip: !windows && process.platform !== 'linux',
  concurrency: windows ? 3 : 1,
}, async t => {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'hub Grok '));
  t.after(() => fs.rmSync(temp, { recursive: true, force: true }));
  const nativeBinary = path.join(temp, 'fixture.exe');
  if (windows) {
    const source = path.join(temp, 'fixture.cs');
    const compile = path.join(temp, 'compile.ps1');
    fs.writeFileSync(source, fixtureSource);
    fs.writeFileSync(compile, "param($Source, $Target)\nAdd-Type -Path $Source -OutputAssembly $Target -OutputType ConsoleApplication -ErrorAction Stop\n");
    const result = spawnSync(powerShell, ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', compile, source, nativeBinary], { encoding: 'utf8', timeout: 30000 });
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr);
  }
  const fixtures = [];
  function fixture(name, fn) {
    fixtures.push(t.test(name, () => fn(createFixture(fs.mkdtempSync(path.join(temp, 'case-')), nativeBinary))));
  }

  for (const legacy of [false, true]) {
    fixture(legacy ? 'migrates legacy 1.x' : 'installs a fresh copy', async f => {
      if (legacy) f.seed();
      const { output, invocation } = await f.run({ skipLogin: '0', signin: 'out' });
      assert.match(output, /grok\s+OK\s+2\.0\.13/);
      assert.match(output, /installed but signed out/i);
      assert.ok(invocation.includes(url));
      assert.ok(invocation.includes('models'));
      assert.match(fs.readFileSync(f.config, 'utf8'), /channel = "unified"/);
    });
  }
  for (const channel of ['unified', 'unified-alpha', 'unified-stable']) {
    fixture(`updates ${channel} in place on repeat runs`, async f => {
      f.seed(channel, '1.2.3');
      const config = fs.readFileSync(f.config, 'utf8');
      for (const update of ['2.0.14', '2.0.15']) {
        const { output, invocation } = await f.run({ update });
        assert.ok(invocation.includes('update'));
        assert.ok(!invocation.includes(url));
        assert.ok(!invocation.includes('models'));
        assert.match(output, /sign-in was not checked/);
        assert.equal(fs.readFileSync(f.version, 'utf8').trim(), update);
        assert.equal(fs.readFileSync(f.config, 'utf8'), config);
      }
    });
  }
  fixture('reports an inconclusive sign-in check', async f => {
    f.seed('unified');
    assert.match((await f.run({ skipLogin: '0', signin: 'unknown' })).output, /sign-in could not be checked/);
  });
  fixture('leaves Grok alone for explicit and saved opt-outs', async f => {
    f.seed();
    for (const args of [['--no-grok'], []]) {
      const { output, invocation } = await f.run({ args });
      assert.match(output, /grok\s+skipped\s+left out/);
      assert.ok(!invocation.includes(url) && !invocation.includes('update') && !invocation.includes('--version'));
      assert.equal(fs.readFileSync(f.version, 'utf8'), '1.0.104');
    }
  });
  for (const install of ['fail', 'noop', 'shadow']) {
    fixture(`reports a vendor ${install} failure and continues`, async f => {
      const { output, invocation } = await f.run({ install, failure: true });
      assert.match(output, /FAILED: grok/);
      if (install === 'shadow') assert.match(output, /shadows/);
      assert.ok(invocation.includes(url));
    });
  }
  fixture('rejects a stale catalog', async f => {
    f.seed('unified');
    f.setCatalog(url.replace('/unified', ''));
    const { output, invocation } = await f.run({ failure: true });
    assert.match(output, /tool list gives/);
    assert.ok(!invocation.includes('update'));
  });
  fixture('rejects conflicting channel markers', async f => {
    f.seed('unified');
    fs.writeFileSync(f.config, '[cli]\nchannel = "stable"\n');
    const { invocation } = await f.run({ failure: true });
    assert.ok(!invocation.includes(url) && !invocation.includes('update'));
  });
  fixture('reports an updater version regression', async f => {
    f.seed('unified');
    const { output, invocation } = await f.run({ failure: true, update: '2.0.12' });
    assert.match(output, /2\.0\.13.*2\.0\.12/);
    assert.ok(invocation.includes('update') && !invocation.includes(url));
  });
  fixture('rejects a shadowing command before update', async f => {
    f.seed('unified');
    f.shadow();
    const { output, invocation } = await f.run({ failure: true });
    assert.match(output, /shadows/);
    assert.ok(!invocation.includes('update') && !invocation.includes('--version'));
  });
  await Promise.all(fixtures);
});

test('Grok server PATH accepts a direct link to the managed command only', { skip: windows }, async t => {
  const { resolveRunner } = await import('../src/native-runner.js');
  const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hub-grok-path-')));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const local = path.join(home, '.local', 'bin');
  const root = path.join(home, '.grok');
  const bin = path.join(root, 'bin');
  const downloads = path.join(root, 'downloads');
  for (const dir of [local, bin, downloads]) fs.mkdirSync(dir, { recursive: true });
  const host = path.join(downloads, 'agent-host-2.0.15');
  fs.copyFileSync('/bin/echo', host);
  fs.symlinkSync(host, path.join(bin, 'agent-host'));
  fs.symlinkSync('agent-host', path.join(bin, 'grok'));
  const alias = path.join(local, 'grok');
  const resolve = () => resolveRunner('grok', { home, env: { PATH: [local, bin].join(path.delimiter) } });
  fs.symlinkSync(path.join(bin, 'grok'), alias);
  assert.equal(resolve().executable, host);
  fs.unlinkSync(alias);
  fs.symlinkSync(host, alias);
  assert.equal(resolve().ok, false, 'a link bypassing the managed entry point shadows it');
});
