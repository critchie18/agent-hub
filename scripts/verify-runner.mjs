import { createHash } from 'node:crypto';
import { resolveRunner } from '../src/native-runner.js';

const [agent, roots] = process.argv.slice(2);
let installRoots;
try {
  installRoots = JSON.parse(roots);
} catch {
  process.exitCode = 2;
}
if (!process.exitCode) {
  const runner = resolveRunner(agent, { config: { agents: { [agent]: { installRoots } } } });
  if (!runner.ok) {
    process.stderr.write(runner.reason + '\n');
    process.exitCode = 2;
  } else {
    const identity = createHash('sha256').update(runner.identity).digest('hex');
    const fields = [identity, runner.executable, runner.museLauncher ? '1' : '0', ...runner.prefixArgs];
    process.stdout.write(fields.join('\0') + '\0');
  }
}
