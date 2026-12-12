// Local runtime waits survive the CLI process. Keep only fixed reason codes,
// never exception text, credentials, task content or command output.
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { hubDir } from './config.js';

const reasons = [
  'lease unavailable', 'launch failed (runner error)',
  'launch failed (unconfirmed start)', 'launch failed (review packet unavailable)',
];

function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

function record(task, computer) {
  const file = path.join(hubDir(), 'dispatch-results', digest([computer, task.project, task.id]));
  const version = digest([task.createdAt, task.phase, task.kind, task.assignee, task.returnedTo,
    task.review, task.askRun?.phase, task.lastReview, task.workedBy]);
  return { file, version };
}

export function runtimeWait(task, computer) {
  const { file, version } = record(task, computer);
  try {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    return saved.version === version && reasons.includes(saved.reason) ? saved.reason : null;
  } catch { return null; }
}

export function saveRuntimeWait(task, computer, reason) {
  const { file, version } = record(task, computer);
  if (!reasons.includes(reason)) {
    if (fs.existsSync(file)) fs.unlinkSync(file);
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = file + '.' + process.pid;
  fs.writeFileSync(temp, JSON.stringify({ version, reason }), { mode: 0o600 });
  fs.renameSync(temp, file);
}
