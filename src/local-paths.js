// AH-0203: finds paths in task text that only mean something on one computer
// (~/..., /home/..., C:\Users\..., file://...). Specs and plans a job needs must live in the
// repo or the knowledge base, where every runner can read them.
import os from 'node:os';
import path from 'node:path';
import { HubError } from './errors.js';

export const LOCAL_PATH_MODES = ['warn', 'refuse', 'off'];
export const DEFAULT_LOCAL_PATHS = Object.freeze({ mode: 'warn', ignore: Object.freeze(['~/.agent-hub/config.json']) });

// Where hub's own run files live. An ignore entry may never cover or sit inside this: those are
// the files that caused AH-0203 (a spec in one computer's ~/.agent-hub/runs).
const RUNS_DIR = '~/.agent-hub/runs';
const RUNS_PROBE = `${RUNS_DIR}/x`;

const BEFORE = String.raw`(?<![\w.~$%/\\-])`;
const STARTS = [
  String.raw`file://[^\s'"<>` + '`' + String.raw`]+`,
  BEFORE + String.raw`~[/\\]\S*`,
  BEFORE + String.raw`\$\{HOME\}(?:[/\\]\S*)?`,
  BEFORE + String.raw`\$HOME(?![\w])(?:[/\\]\S*)?`,
  BEFORE + String.raw`%USERPROFILE%(?:[/\\]\S*)?`,
  BEFORE + String.raw`/(?:home|Users|root|tmp|var|opt|mnt|srv)(?=[/\\]|$|[\s'"` + '`' + String.raw`),;\]])\S*`,
  BEFORE + String.raw`[A-Za-z]:[\\/]\S*`,
  BEFORE + String.raw`\\\\[\w.$-]+\\\S+`,
];
const PATH_RE = new RegExp(STARTS.join('|'), 'gi');
const URL_RE = /\b[a-z][a-z0-9+.-]*:\/\/\S+/gi;
const TRAILING = /[.,;:!?)\]}'"`>]+$/;

/** Removes code fences and inline code from prose, so command examples don't count. */
export function stripCode(text) {
  return String(text ?? '')
    .replace(/^[ \t]*(```|~~~)[^\n]*\n[\s\S]*?(?:^[ \t]*\1[^\n]*$|(?![\s\S]))/gm, ' ')
    .replace(/(`+)[\s\S]*?\1/g, ' ');
}

/**
 * AH-0261: steps 1-5 of normalizePath. Returns the path with home variables written as ~ and
 * . / .. / repeated / segments collapsed, but absolute home roots (/home/x, C:/Users/x) not yet
 * rewritten, plus whether the input was written in Windows form (decided before \ becomes /).
 */
function collapsePath(p) {
  let s = String(p ?? '').trim();
  if (!s) return { s: '', isWindows: false };
  s = s.replace(/^file:\/\/(localhost)?/i, '');
  if (!s) return { s: '', isWindows: false };
  const isUnc = /^\\\\[^\\/]+[\\/][^\\/]+/.test(s);
  const isWindows = s.includes('\\') || /^\/?[A-Za-z]:(?:[\\/]|$)/.test(s) || /^%USERPROFILE%(?:[\\/]|$)/i.test(s);
  s = s.replace(/\\/g, '/');
  if (!isUnc && /^\/[A-Za-z]:(?:\/|$)/.test(s)) s = s.slice(1); // file:///C:/...
  s = s
    .replace(/^\$\{HOME\}(?=\/|$)/, '~')
    .replace(/^\$HOME(?=\/|$)/, '~')
    .replace(/^%USERPROFILE%(?=\/|$)/i, '~');
  if (isUnc) {
    const m = /^\/\/[^/]+\/[^/]+/.exec(s);
    const rest = s.slice(m[0].length);
    s = rest === '' ? m[0] : m[0] + path.posix.normalize(rest);
  } else if (s === '~' || s.startsWith('~/')) {
    if (s !== '~') {
      const sub = s.slice(2).replace(/^\/+/, '');
      if (sub === '') s = '~/';
      else {
        const norm = path.posix.normalize(sub);
        s = norm === '.' ? '~' : norm === './' ? '~/' : `~/${norm}`;
      }
    }
  } else if (/^[A-Za-z]:(?:\/|$)/.test(s)) {
    const rest = s.slice(2);
    if (rest !== '') s = s.slice(0, 2) + path.posix.normalize(rest);
  } else {
    s = path.posix.normalize(s);
  }
  return { s, isWindows };
}

/**
 * The same path written with ~ for the home folder and / between parts, so
 * ~/x, $HOME/x, /home/casey/x and C:\Users\casey\x compare equal. . and .. segments are collapsed
 * (.. never climbs out of a drive or share; ~/.. stays visible so settings can refuse it), and case
 * is folded only for paths written in Windows form; POSIX paths stay case-sensitive. Looks at the
 * text only, never at process.platform.
 */
export function normalizePath(p) {
  const { s: collapsed, isWindows } = collapsePath(p);
  const s = collapsed
    .replace(/^\/(?:home|Users)\/[^/]+(?=\/|$)/, '~')
    .replace(/^\/root(?=\/|$)/, '~')
    .replace(/^[A-Za-z]:\/Users\/[^/]+(?=\/|$)/i, '~');
  return isWindows ? s.toLowerCase() : s;
}

function ignored(p, ignore) {
  const n = normalizePath(p);
  return ignore.some((entry) => {
    const e = normalizePath(entry);
    return e.endsWith('/') ? n.startsWith(e) || `${n}/` === e : n === e;
  });
}

/**
 * Paths in text that only mean something on one computer, in order, each once.
 * mode 'link': the text is one link value, checked whole. mode 'prose': code spans and fences are skipped.
 * URLs (http, https, ...) never count, except file://.
 */
export function localPaths(text, { mode = 'prose', ignore = DEFAULT_LOCAL_PATHS.ignore } = {}) {
  let s = String(text ?? '');
  if (mode === 'prose') s = stripCode(s);
  s = s.replace(URL_RE, (u) => (/^file:\/\//i.test(u) ? u : ' '));
  const out = [];
  for (const m of s.matchAll(PATH_RE)) {
    const p = m[0].replace(TRAILING, '');
    if (p.length < 2 || out.includes(p) || ignored(p, ignore)) continue;
    out.push(p);
  }
  return out;
}

/** Validates the tasks.localPaths and tasks.localPathsIgnore settings; throws a HubError naming the setting. */
export function localPathSettings(config) {
  const tasks = config?.tasks;
  if (tasks !== undefined && tasks !== null && (typeof tasks !== 'object' || Array.isArray(tasks))) {
    throw new HubError('The "tasks" setting in ~/.agent-hub/config.json must be an object, e.g. { "localPaths": "warn" }.');
  }
  const mode = tasks?.localPaths ?? DEFAULT_LOCAL_PATHS.mode;
  if (!LOCAL_PATH_MODES.includes(mode)) {
    throw new HubError(`tasks.localPaths in ~/.agent-hub/config.json must be ${LOCAL_PATH_MODES.map((m) => `"${m}"`).join(', ')} (default "warn"), not ${JSON.stringify(mode)}.`);
  }
  const ignore = tasks?.localPathsIgnore ?? DEFAULT_LOCAL_PATHS.ignore;
  if (!Array.isArray(ignore) || ignore.some((e) => typeof e !== 'string' || !e.trim())) {
    throw new HubError('tasks.localPathsIgnore in ~/.agent-hub/config.json must be a list of paths, e.g. ["~/.agent-hub/config.json"].');
  }
  for (const entry of ignore) {
    const e = normalizePath(entry);
    if (e === '~/..' || e.startsWith('~/../')) {
      throw new HubError(`tasks.localPathsIgnore can't include "${entry}": it climbs above ~ with "..", which can resolve into another user's ~/.agent-hub/runs. Name specific paths under ~ or another folder without climbing above ~.`);
    }
    if (e === '~' || e === '/' || e === RUNS_DIR || (e.endsWith('/') && RUNS_PROBE.startsWith(e))) {
      throw new HubError(`tasks.localPathsIgnore can't include "${entry}": it covers ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Name specific files outside ~/.agent-hub/runs instead.`);
    }
    if (e.startsWith(`${RUNS_DIR}/`)) {
      throw new HubError(`tasks.localPathsIgnore can't include "${entry}": it is inside ~/.agent-hub/runs, where hub's own run files live, which is the case this check exists for. Put shared files in the repo or knowledge base instead.`);
    }
  }
  return { mode, ignore: [...ignore] };
}

/** The note for one path. */
export function localPathWarning(where, p) {
  return `${where} names ${p}, a file on one computer. Other AIs can't read it. Put it in the repo (docs/specs or docs/plans, through a PR) or the knowledge base, and point to that instead.`;
}

/**
 * Checks text a task write is about to store. fields: [{ where, text, mode: 'link'|'prose' }].
 * Returns the notes (empty when none or the check is off). Under "refuse", when mayRefuse is true,
 * throws instead and nothing should be written.
 */
export function checkLocalPaths(fields, settings, { mayRefuse = true } = {}) {
  if (settings.mode === 'off') return [];
  const notes = [];
  for (const { where, text, mode } of fields) {
    for (const p of localPaths(text, { mode, ignore: settings.ignore })) notes.push(localPathWarning(where, p));
  }
  if (notes.length && settings.mode === 'refuse' && mayRefuse) {
    throw new HubError(`${notes.join('\n')}\n(Refused because tasks.localPaths is "refuse" in ~/.agent-hub/config.json.)`);
  }
  return notes;
}

const day = (at) => {
  const d = at instanceof Date ? at : at?.toDate?.() ?? (at ? new Date(at) : null);
  return d && !Number.isNaN(d.getTime()) ? d.toISOString().slice(0, 10) : '?';
};

/**
 * Where one task names local paths. Linked: a link value (needs action). Mentioned: the title,
 * details, a history note or the last handoff's next step (for information).
 */
export function taskLocalPaths(task, events = [], { ignore = DEFAULT_LOCAL_PATHS.ignore } = {}) {
  const linked = [];
  const mentioned = [];
  for (const [kind, url] of Object.entries(task.links || {})) {
    for (const p of localPaths(url, { mode: 'link', ignore })) linked.push({ task: task.id, where: `${kind} link`, path: p });
  }
  const prose = [['title', task.title], ['details', task.details], ['last handoff next step', task.lastHandoff?.next]];
  for (const e of events) {
    if (e.action === 'note' || e.action === 'handoff') prose.push([`${e.action} (${day(e.at)}, ${e.agent || '?'})`, e.note]);
  }
  for (const [where, text] of prose) {
    for (const p of localPaths(text, { mode: 'prose', ignore })) {
      if (!mentioned.some((m) => m.path === p && m.where === where)) mentioned.push({ task: task.id, where, path: p });
    }
  }
  return { linked, mentioned };
}

/** Every open task's local paths. events(id) reads one task's history. */
export async function localPathReport(tasks, events, settings) {
  const linked = [];
  const mentioned = [];
  for (const t of tasks) {
    const r = taskLocalPaths(t, await events(t.id), settings);
    linked.push(...r.linked);
    mentioned.push(...r.mentioned);
  }
  return { linked, mentioned };
}

const SHOW = 20;
const lines = (items) => {
  const out = items.slice(0, SHOW).map((i) => `${i.task} ${i.where}: ${i.path}`);
  if (items.length > SHOW) out.push(`and ${items.length - SHOW} more (hub doctor --json lists all)`);
  return out.join('; ');
};

function currentUser() {
  try {
    return os.userInfo().username;
  } catch {
    return process.env.USER || process.env.USERNAME || null;
  }
}

/**
 * AH-0223: a path only one computer has, which needs moving before other AIs can read it:
 * hub's run folder (~/.agent-hub/runs/...) or another user's home folder. Generic places
 * (/tmp, ~/.claude, ~/.agent-hub/reviews) are not.
 */
export function oneComputerOnly(p, { user = currentUser() } = {}) {
  if (/^~\/\.agent-hub\/runs(?:\/|$)/.test(normalizePath(p))) return true;
  const { s } = collapsePath(p);
  const owner = /^(?:\/home|\/Users|[A-Za-z]:\/Users)\/([^/]+)/i.exec(s)?.[1];
  return Boolean(owner) && owner.toLowerCase() !== String(user ?? '').toLowerCase();
}

/**
 * Mentions grouped by task, each path once. Tasks with a one-computer-only path come first and are
 * all listed; the others are cut after SHOW tasks (--json lists all).
 */
const mentionLines = (items, { user }) => {
  const byTask = new Map();
  for (const i of items) {
    if (!byTask.has(i.task)) byTask.set(i.task, []);
    const paths = byTask.get(i.task);
    if (!paths.some((x) => x.path === i.path)) paths.push({ path: i.path, only: oneComputerOnly(i.path, { user }) });
  }
  const groups = [...byTask].map(([task, paths]) => ({ task, only: paths.some((x) => x.only), paths: [...paths.filter((x) => x.only), ...paths.filter((x) => !x.only)] }));
  const text = (g) => `${g.task}: ${g.paths.map((x) => x.path).join(', ')}`;
  const first = groups.filter((g) => g.only);
  const rest = groups.filter((g) => !g.only);
  const out = [...first.map(text), ...rest.slice(0, SHOW).map(text)];
  if (rest.length > SHOW) out.push(`and ${rest.length - SHOW} more task${rest.length - SHOW === 1 ? '' : 's'} (hub doctor --json lists all)`);
  return { first: first.length, tasks: groups.length, text: out.join('; ') };
};

/** hub doctor's "Task files" checks from a report. */
export function localPathChecks(report, { user = currentUser() } = {}) {
  const G = 'Task files';
  const linked = report.linked.length
    ? { group: G, status: 'fix', label: 'Linked', detail: `${report.linked.length} open task link${report.linked.length === 1 ? '' : 's'} name a file on one computer: ${lines(report.linked)}`,
      fix: 'put each file in the repo (docs/specs or docs/plans, through a PR) or the knowledge base, then hub task link <id> <kind> <new place>', items: report.linked }
    : { group: G, status: 'ok', label: 'Linked', detail: 'no open task links a file on one computer', items: [] };
  const mentioned = report.mentioned.length
    ? (() => {
      const m = mentionLines(report.mentioned, { user });
      const n = report.mentioned.length;
      const lead = m.first ? `; tasks naming a file only one computer has (another user's home folder or ~/.agent-hub/runs) come first (${m.first})` : '';
      return { group: G, status: 'info', label: 'Mentioned', detail: `${n} mention${n === 1 ? '' : 's'} of a file on one computer in ${m.tasks} task${m.tasks === 1 ? '' : 's'} (for information)${lead}: ${m.text}`, items: report.mentioned };
    })()
    : { group: G, status: 'ok', label: 'Mentioned', detail: 'none', items: [] };
  return [linked, mentioned];
}

/** One line for a job prompt, or null. Names where, never the paths (they stay in the untrusted block). */
export function localPathPromptLine(task, settings = DEFAULT_LOCAL_PATHS) {
  const { linked, mentioned } = taskLocalPaths(task, [], settings);
  const where = [...new Set([...linked, ...mentioned].map((i) => i.where))];
  if (!where.length) return null;
  return `Some of this task's links or text name files on one computer, which may not exist here; don't try to read them (${where.join(', ')}). If you need one, record changes (or a question) asking for it in the repo or knowledge base.`;
}
