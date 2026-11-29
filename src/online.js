import { spawn } from 'node:child_process';
import { HubError } from './errors.js';
import { runCmd, which, launch } from './doctor.js';
import { readConfig, writeConfig } from './config.js';
import { ROOT } from './version.js';
import { newPasscode, setPasscode, makeStaticToken, revokeAll } from './remote.js';

/**
 * hub online: puts the hub on the internet (Google Cloud Run, in your own Firebase project) for
 * apps that can't run it on your computer, such as the ChatGPT app and Grok Bot.
 */

export const SERVICE = 'agent-hub';
const RUNTIME_SA = 'agent-hub-online';
const BUILD_SA = 'agent-hub-build';

const saEmail = (name, project) => `${name}@${project}.iam.gserviceaccount.com`;

/** Runs gcloud with its output shown live (for the slow deploy). Resolves to the exit code. */
function gcloudLive(args) {
  return new Promise((resolve) => {
    const exe = which('gcloud') || 'gcloud';
    const [file, fileArgs, extra] = launch(exe, args);
    const child = spawn(file, fileArgs, { stdio: 'inherit', windowsHide: true, ...extra });
    child.on('error', () => resolve(127));
    child.on('close', (code) => resolve(code ?? 1));
  });
}

/** The steps, separately so they can be tested without a real Google account. */
export function deployArgs({ project, region, root = ROOT }) {
  return [
    'run', 'deploy', SERVICE, '--source', root, '--region', region, '--project', project,
    '--service-account', saEmail(RUNTIME_SA, project),
    '--build-service-account', `projects/${project}/serviceAccounts/${saEmail(BUILD_SA, project)}`,
    '--no-invoker-iam-check', // anyone can reach it; hub's own passcode sign-in decides who gets in
    '--max-instances', '1', '--min-instances', '0', '--memory', '512Mi', '--cpu', '1', '--concurrency', '40',
    '--set-env-vars', `HUB_CLOUD=1,HUB_GITHUB=defer,HUB_PROJECT_ID=${project}`,
    '--quiet',
  ];
}

export function setupSteps({ project }) {
  const runtime = saEmail(RUNTIME_SA, project);
  const build = saEmail(BUILD_SA, project);
  return [
    { what: 'Turning on the Google services hub needs (Cloud Run, Cloud Build, Artifact Registry)', args: ['services', 'enable', 'run.googleapis.com', 'cloudbuild.googleapis.com', 'artifactregistry.googleapis.com', 'iam.googleapis.com', '--project', project] },
    { what: "Creating the online hub's own identity (no key files)", args: ['iam', 'service-accounts', 'create', RUNTIME_SA, '--display-name', 'Agent Hub online', '--project', project], okIf: /already exists/i },
    { what: 'Letting it use the database', args: ['projects', 'add-iam-policy-binding', project, '--member', `serviceAccount:${runtime}`, '--role', 'roles/datastore.user', '--condition', 'None', '--quiet'] },
    { what: 'Creating an identity for building it', args: ['iam', 'service-accounts', 'create', BUILD_SA, '--display-name', 'Agent Hub build', '--project', project], okIf: /already exists/i },
    { what: 'Letting that identity build it', args: ['projects', 'add-iam-policy-binding', project, '--member', `serviceAccount:${build}`, '--role', 'roles/cloudbuild.builds.builder', '--condition', 'None', '--quiet'] },
  ];
}

function projectOrThrow() {
  const cfg = readConfig() || {};
  if (!cfg.projectId) throw new HubError('This computer isn\'t connected to the hub yet. Run  hub init <your-firebase-project-id>  first.');
  if (!which('gcloud')) throw new HubError('The Google Cloud CLI (gcloud) is needed. Run the Agent Hub installer again.');
  return cfg;
}

async function serviceUrl(project, region) {
  const r = await runCmd('gcloud', ['run', 'services', 'describe', SERVICE, '--region', region, '--project', project, '--format', 'value(status.url)'], { timeout: 120000 });
  return r.code === 0 ? r.out.trim().split('\n').pop().trim() : null;
}

async function health(url) {
  try {
    const r = await fetch(`${url}/health`, { signal: AbortSignal.timeout(20000) });
    return r.ok ? await r.json() : null;
  } catch {
    return null;
  }
}

export function connectInstructions(url, passcode) {
  return [
    `Your hub online:  ${url}/mcp`,
    ...(passcode ? ['', `Your hub passcode (shown only now; keep it in your password manager):  ${passcode}`] : []),
    '',
    'ChatGPT app: Settings > Apps & Connectors > Advanced settings > turn on Developer mode,',
    '  then Create (or "Add custom connector"): name  Agent Hub,  URL  ' + `${url}/mcp` + ',  authentication  OAuth.',
    '  It opens the hub sign-in page: choose "chatgpt" and enter your passcode.',
    '  (On ChatGPT Plus, custom connectors may only be allowed to read: search, memory, tasks.)',
    '',
    'Grok Bot: ask it in chat to add a remote MCP server named "agent-hub" with the URL above.',
    '  If it offers a sign-in, choose "grok-bot". If it asks for a header instead, make a token with',
    '  hub online token --agent grok-bot   and give it as  Authorization: Bearer <token>.',
    '',
    'Any other app that takes a remote MCP server works the same way.',
  ].join('\n');
}

/** hub online setup | update */
export async function onlineDeploy(hub, { region = null, print, setup = true }) {
  const cfg = projectOrThrow();
  const project = cfg.projectId;
  region = region || cfg.onlineRegion || 'us-central1';
  if (setup) {
    const billing = await runCmd('gcloud', ['billing', 'projects', 'describe', project, '--format', 'value(billingEnabled)'], { timeout: 60000 });
    if (billing.code === 0 && /false/i.test(billing.out)) {
      throw new HubError(`Billing isn't turned on for ${project} yet, and Google needs it to run the online hub (it stays within the free amounts).\n` +
        `Turn it on here:  https://console.cloud.google.com/billing/linkedaccount?project=${project}\nThen run  hub online setup  again.`);
    }
    for (const step of setupSteps({ project })) {
      print(`- ${step.what}...`);
      const r = await runCmd('gcloud', step.args, { timeout: 300000 });
      if (r.code !== 0 && !(step.okIf && step.okIf.test(r.out))) {
        throw new HubError(`That step didn't work. Google said:\n${r.out.split('\n').filter((l) => l.trim()).slice(-6).join('\n')}\n\nFix that (or send me this message), then run  hub online setup  again.`);
      }
    }
  }
  let passcode = null;
  const remote = await hub.db.collection('meta').doc('remote').get();
  if (!remote.exists || !remote.data().passcode) {
    passcode = newPasscode();
    await setPasscode(hub, passcode);
  }
  print(`- Building and starting the online hub in ${region} (this takes a few minutes the first time)...`);
  let code = await gcloudLive(deployArgs({ project, region }));
  if (code !== 0 && setup) {
    // New permissions can take a minute to reach Google's build system.
    print('- That failed; new permissions can take a minute to apply. Trying once more in 60 seconds...');
    await new Promise((r) => setTimeout(r, 60000));
    code = await gcloudLive(deployArgs({ project, region }));
  }
  if (code !== 0) throw new HubError('Starting the online hub didn\'t work; the messages above say why. Send them to me, or fix what they say and run  hub online setup  again.');
  const url = await serviceUrl(project, region);
  if (!url) throw new HubError('The online hub started, but its address couldn\'t be read. Run  hub online status.');
  writeConfig({ ...(readConfig() || {}), onlineUrl: url, onlineRegion: region });
  const h = await health(url);
  print('');
  print(h ? `The online hub is running (hub ${h.version}).` : 'The online hub was deployed but isn\'t answering yet; give it a minute, then run  hub online status.');
  if (setup || passcode) {
    print('');
    print(connectInstructions(url, passcode));
  } else {
    print(`Address: ${url}/mcp   (how to connect apps:  hub online status)`);
  }
  return { url, region, passcode: Boolean(passcode) };
}

export async function onlineStatus() {
  const cfg = projectOrThrow();
  if (!cfg.onlineUrl) return { text: 'The hub isn\'t online yet. Put it online:  hub online setup', url: null };
  const h = await health(cfg.onlineUrl);
  return {
    url: cfg.onlineUrl,
    running: Boolean(h),
    text: `${h ? `Running (hub ${h.version})` : 'Not answering right now'}: ${cfg.onlineUrl}/mcp\n\n${connectInstructions(cfg.onlineUrl, null)}`,
  };
}

export async function onlinePasscode(hub, { keep = false } = {}) {
  const passcode = newPasscode();
  await setPasscode(hub, passcode, { revoke: !keep });
  return `New hub passcode (shown only now):  ${passcode}\n${keep ? 'Apps already signed in stay signed in.' : 'Every app was signed out; sign in again with the new passcode.'}`;
}

export async function onlineToken(hub, agent, label) {
  const token = await makeStaticToken(hub, agent, label);
  return `A fixed token for ${agent} (shown only now; give it to the app as the header  Authorization: Bearer <token>):\n  ${token}\nRevoke all sign-ins and tokens any time:  hub online signout`;
}

export async function onlineSignout(hub) {
  await revokeAll(hub);
  return 'Every app was signed out of the online hub. They can sign in again with your passcode.';
}

export async function onlineOff() {
  const cfg = projectOrThrow();
  const region = cfg.onlineRegion || 'us-central1';
  const code = await gcloudLive(['run', 'services', 'delete', SERVICE, '--region', region, '--project', cfg.projectId, '--quiet']);
  if (code !== 0) throw new HubError('Removing the online hub didn\'t work; the messages above say why.');
  const { onlineUrl, onlineRegion, ...rest } = cfg;
  writeConfig(rest);
  return 'The online hub was removed. Your hub data is untouched; run  hub online setup  to put it back.';
}
