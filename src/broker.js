import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import { parseArgs } from 'node:util';
import { HubError } from './errors.js';
import { strictestGitHubMode } from './github-mode.js';

/**
 * AH-0241 step 2: the job broker. Once AI jobs run as their own user (jobs.runAs), that user holds no
 * database key. Every `hub` command a job runs goes through this broker instead: a small server that
 * runs as the operator (the hub service), listens on a local Unix socket that only the AI user's group
 * can reach, and runs the command for the job as the operator.
 *
 * Everyone who connects is treated as an AI job, whoever they are: the broker always sets HUB_RUN_ID
 * on the command it runs, so person-only commands (hub run <id>, task approve, review-reset, raising
 * maxParallel) refuse, and it only runs the commands on JOB_COMMANDS. The person never uses the
 * broker; they run hub directly as the operator.
 *
 * Wire format, one JSON object per line both ways:
 *   client -> broker: first {argv, cwd, env}, then {t:'i', d:<base64>} for input and {t:'end'}.
 *   broker -> client: {t:'o'|'e', d:<base64>} for output and errors, then {t:'x', code}.
 */

/** The hub commands a job may run through the broker. Anything else is refused. */
export const JOB_COMMANDS = Object.freeze([
  'protocol', 'start', 'status', 'ask', 'add', 'task', 'tasks', 'show', 'claim', 'done', 'release',
  'handoff', 'last', 'note', 'notes', 'kb', 'memory', 'search', 'out', 'back', 'usage', 'agents',
  'run', 'mcp', 'hook', 'statusline', 'help',
]);

/** Environment a job may pass through. Everything else comes from the broker's own environment. */
export const JOB_ENV = Object.freeze(['HUB_AGENT', 'HUB_RUN_ID', 'HUB_PROJECT', 'HUB_DEFAULT_PROJECT', 'HUB_NO_DISPATCH', 'NO_COLOR']);

/** Passed through only to make GitHub sync stricter (see jobEnv). */
const CLIENT_ENV = Object.freeze([...JOB_ENV, 'HUB_GITHUB']);

const MAX_HEADER = 256 * 1024;

/** The commands that read their input, which the client passes through. */
export const READS_INPUT = Object.freeze(['mcp', 'hook', 'statusline']);

/** The hub command word in argv, parsed the way the CLI parses it. strict: throw on unknown options. */
export function commandOf(argv, options, { strict = false } = {}) {
  try {
    return parseArgs({ args: argv, options, allowPositionals: true, strict: true }).positionals[0] ?? 'help';
  } catch (e) {
    if (strict) throw e;
    return null;
  }
}

/** Why this request can't run, or null. */
export function requestProblem(req, options) {
  if (!req || typeof req !== 'object') return 'the request is not a JSON object';
  const { argv, cwd, env } = req;
  if (!Array.isArray(argv) || !argv.every((a) => typeof a === 'string')) return 'argv must be a list of strings';
  if (argv.some((a) => a.includes('\0'))) return 'argv contains a NUL character';
  let cmd;
  try {
    cmd = commandOf(argv, options, { strict: true });
  } catch (e) {
    return e.message;
  }
  if (!JOB_COMMANDS.includes(cmd)) return `hub ${cmd} isn't available inside an AI job (AH-0241). Ask the person to run it.`;
  if (typeof cwd !== 'string' || !path.isAbsolute(cwd) || cwd.includes('\0')) return 'cwd must be an absolute folder path';
  if (env !== undefined && (typeof env !== 'object' || env === null || Array.isArray(env))) return 'env must be an object';
  return null;
}

/** The environment for the command the broker runs: its own, plus allowed job values, and always HUB_RUN_ID. */
export function jobEnv(base, given = {}) {
  const env = { ...base };
  for (const k of ['HUB_RUN_ID', ...JOB_ENV]) delete env[k];
  for (const k of JOB_ENV) {
    const v = given[k];
    if (typeof v === 'string' && !v.includes('\0')) env[k] = v;
  }
  // A job may make GitHub sync stricter (off > defer > normal), never looser than the broker's own.
  const github = strictestGitHubMode(base.HUB_GITHUB, typeof given.HUB_GITHUB === 'string' ? given.HUB_GITHUB : null);
  if (github) env.HUB_GITHUB = github;
  // Fail closed: even a job that sent no run ID is a job here.
  if (!env.HUB_RUN_ID) env.HUB_RUN_ID = 'brokered';
  env.HUB_BROKERED = '1';
  delete env.HUB_BROKER; // the command runs locally, not back through the broker
  return env;
}

/** Why the socket's folder isn't safe (anyone can reach it), or null. */
export function socketFolderProblem(dir, { stat = fs.statSync } = {}) {
  let st;
  try {
    st = stat(dir);
  } catch {
    return `the folder ${dir} doesn't exist. Create it owned by the operator, with the AI user's group and mode 750 (systemd: RuntimeDirectory=agent-hub, RuntimeDirectoryMode=0750, Group=<AI user's group>).`;
  }
  if (!st.isDirectory()) return `${dir} isn't a folder.`;
  if (st.mode & 0o007) return `${dir} can be opened by every user on this computer (mode ${(st.mode & 0o777).toString(8)}). Set it to 750 with the AI user's group, so only that group reaches the broker.`;
  return null;
}

const frame = (obj) => `${JSON.stringify(obj)}\n`;

/**
 * Starts the broker. hubCommand is how to run hub as the operator: [file, ...args] (default: this node
 * and bin/hub.js). Resolves to the net.Server once listening.
 */
export async function startBroker({ socketPath, hubCommand, env = process.env, log = (s) => console.error(s), checkFolder = true, workDir = os.homedir() } = {}) {
  if (!socketPath || !path.isAbsolute(socketPath)) throw new HubError('The broker needs an absolute socket path (jobs.brokerSocket in ~/.agent-hub/config.json, e.g. /run/agent-hub/broker.sock).');
  if (process.platform === 'win32') throw new HubError('The job broker runs on Linux only (AH-0241).');
  if (checkFolder) {
    const why = socketFolderProblem(path.dirname(socketPath));
    if (why) throw new HubError(`The broker won't start: ${why}`);
  }
  try {
    if (fs.lstatSync(socketPath).isSocket()) fs.unlinkSync(socketPath);
    else throw new HubError(`${socketPath} exists and isn't a socket; remove it first.`);
  } catch (e) {
    if (e instanceof HubError) throw e;
  }
  const { OPTIONS: options } = await import('./cli.js');
  const [file, ...pre] = hubCommand || [process.execPath, fileURLToPath(new URL('../bin/hub.js', import.meta.url))];
  const server = net.createServer((sock) => handle(sock, { file, pre, env, log, options, workDir }));
  const oldMask = process.umask(0o117); // socket created 660
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(socketPath, resolve);
    });
  } finally {
    process.umask(oldMask);
  }
  fs.chmodSync(socketPath, 0o660);
  log(`hub job broker listening on ${socketPath}`);
  return server;
}

function handle(sock, { file, pre, env, log, options, workDir }) {
  let buf = '';
  let child = null;
  let done = false;
  const send = (obj) => {
    if (!sock.destroyed) sock.write(frame(obj));
  };
  const finish = (code) => {
    if (done) return;
    done = true;
    send({ t: 'x', code });
    sock.end();
  };
  const onLine = (line) => {
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      send({ t: 'e', d: Buffer.from('hub broker: bad request\n').toString('base64') });
      return finish(2);
    }
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      send({ t: 'e', d: Buffer.from('hub broker: bad request\n').toString('base64') });
      if (child && child.exitCode === null) child.kill('SIGTERM');
      return finish(2);
    }
    if (!child) {
      const why = requestProblem(msg, options);
      if (why) {
        send({ t: 'e', d: Buffer.from(`${why}\n`).toString('base64') });
        return finish(2);
      }
      const childEnv = jobEnv(env, msg.env || {});
      try {
        // Never in the job's folder: anything there (a repository's git config, a planted file) is
        // the AI's to change, and this runs as the operator. The job names its project instead.
        child = spawn(file, [...pre, ...msg.argv], { cwd: workDir, env: childEnv, stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        send({ t: 'e', d: Buffer.from(`hub broker: ${e.message}\n`).toString('base64') });
        return finish(1);
      }
      child.on('error', (e) => {
        send({ t: 'e', d: Buffer.from(`hub broker: can't run hub: ${e.message}\n`).toString('base64') });
        finish(1);
      });
      child.stdout.on('data', (d) => send({ t: 'o', d: d.toString('base64') }));
      child.stderr.on('data', (d) => send({ t: 'e', d: d.toString('base64') }));
      child.stdin.on('error', () => {});
      child.on('close', (code) => finish(code ?? 1));
      log(`hub job broker: ${childEnv.HUB_AGENT || '?'} ran hub ${msg.argv.slice(0, 2).join(' ')}`);
      return;
    }
    if (msg.t === 'i' && typeof msg.d === 'string') child.stdin.write(Buffer.from(msg.d, 'base64'));
    else if (msg.t === 'end') child.stdin.end();
  };
  sock.setEncoding('utf8'); // keeps a character split across reads whole
  sock.on('data', (chunk) => {
    buf += chunk;
    if (!child && buf.length > MAX_HEADER) {
      send({ t: 'e', d: Buffer.from('hub broker: request too large\n').toString('base64') });
      return finish(2);
    }
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      // Whatever a caller sends ends at most its own request, never the broker.
      if (line.trim()) {
        try {
          onLine(line);
        } catch {
          send({ t: 'e', d: Buffer.from('hub broker: bad request\n').toString('base64') });
          if (child && child.exitCode === null) child.kill('SIGTERM');
          finish(2);
        }
      }
      if (done) return;
    }
  });
  const stop = () => {
    if (child && child.exitCode === null) child.kill('SIGTERM');
  };
  sock.on('close', stop);
  sock.on('error', stop);
}

/**
 * The job side: runs `hub <argv>` through the broker at socketPath, passing stdin through and writing
 * the output here. Resolves to the exit code.
 */
export async function brokerClient(socketPath, argv, { cwd = process.cwd(), env = process.env, stdin = process.stdin, stdout = process.stdout, stderr = process.stderr } = {}) {
  const { OPTIONS: options } = await import('./cli.js');
  let project = null;
  try {
    const { resolveProject } = await import('./project.js');
    project = resolveProject(undefined, cwd);
  } catch {
    // no project here: commands that need one say so
  }
  return brokerSession(socketPath, argv, { cwd, env, stdin, stdout, stderr, options, project });
}

function brokerSession(socketPath, argv, { cwd, env, stdin, stdout, stderr, options, project }) {
  return new Promise((resolve) => {
    const sock = net.createConnection(socketPath);
    let buf = '';
    let code = null;
    const given = {};
    for (const k of CLIENT_ENV) if (typeof env[k] === 'string') given[k] = env[k];
    // The broker doesn't look in the job's folder, so work out its project here, as the job's user.
    // A default only: an MCP call that names its own folder still gets that folder's project.
    if (project) given.HUB_DEFAULT_PROJECT = project;
    sock.on('connect', () => {
      sock.write(frame({ argv, cwd, env: given }));
      // hub mcp, the Claude hooks and Claude's status line read their input; other commands get none.
      if (stdin && !stdin.isTTY && READS_INPUT.includes(commandOf(argv, options))) {
        stdin.on('data', (d) => sock.write(frame({ t: 'i', d: Buffer.from(d).toString('base64') })));
        stdin.on('end', () => sock.write(frame({ t: 'end' })));
      } else {
        sock.write(frame({ t: 'end' }));
      }
    });
    sock.setEncoding('utf8');
    sock.on('data', (chunk) => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          continue;
        }
        if (msg.t === 'o') stdout.write(Buffer.from(msg.d, 'base64'));
        else if (msg.t === 'e') stderr.write(Buffer.from(msg.d, 'base64'));
        else if (msg.t === 'x') code = Number.isInteger(msg.code) ? msg.code : 1;
      }
    });
    sock.on('error', (e) => {
      stderr.write(`hub: can't reach the hub job broker at ${socketPath} (${e.code || e.message}). Is the hub service running?\n`);
      resolve(1);
    });
    sock.on('close', () => {
      if (stdin && typeof stdin.pause === 'function') stdin.pause();
      resolve(code ?? 1);
    });
  });
}
