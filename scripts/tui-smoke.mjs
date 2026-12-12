import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { createServer, request as forward } from 'node:http';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';
import { bounded, cleanup, closeServer, executable, listen, providerID, repository, SmokeError, SmokeHost } from './smoke-host.ts';

assert(process.argv.length <= 3 && !process.argv[2]?.startsWith('--'), 'Usage: node scripts/tui-smoke.mjs [pluginDirectory]');
const pluginDirectory = resolve(process.argv[2] ?? repository);
const modules = process.env.OPENCODE_TUI_TEST_MODULES;
assert(modules, 'Set OPENCODE_TUI_TEST_MODULES to an existing node_modules directory containing @lydell/node-pty and @xterm/headless. This harness does not install dependencies.');
const require = createRequire(join(resolve(modules), '__image_tui_smoke__.cjs'));
const pty = require('@lydell/node-pty');
const { Terminal } = require('@xterm/headless');
const token = `synthetic-${randomUUID()}`;
const host = new SmokeHost({ kind: 'tui', pluginDirectory, network: { token, account: 'synthetic-unused' } });
const { statuses } = host;
const api = host.api.bind(host);
const screenshots = [];
let tuiEventStream;
let requests = 0;
let terminal;
let child;
let exited;
let exitCode;
let rendered = Promise.resolve();
let recording = '';
let passed = false;

host.providerServer.on('request', (request, response) => {
  requests++;
  host.fail('Unexpected synthetic network request during palette test.');
  request.resume();
  response.writeHead(500).end('No model or image requests are allowed in the palette test.');
});

// Drop only the TUI's event connection. The independent status observer stays
// connected to the private host so a missing toast is distinct from a missing event.
const relay = createServer((request, response) => {
  const upstream = forward(host.url, {
    method: request.method, path: request.url, headers: { ...request.headers, host: new URL(host.url).host },
  }, incoming => {
    response.writeHead(incoming.statusCode, incoming.headers);
    if (request.url.split('?')[0] === '/api/event' && incoming.statusCode === 200) {
      incoming.once('data', () => { tuiEventStream = response; });
    }
    incoming.on('error', () => response.destroy());
    incoming.pipe(response);
  });
  upstream.on('error', () => response.destroy());
  response.on('close', () => upstream.destroy());
  request.pipe(upstream);
});

function until(condition, message) {
  return host.until(() => {
    assert(exitCode === undefined, 'Owned TUI exited unexpectedly.');
    return condition();
  }, message);
}

async function screen() {
  await rendered;
  const buffer = terminal.buffer.active;
  return Array.from({ length: terminal.rows }, (_, row) => buffer.getLine(buffer.viewportY + row)?.translateToString(true) ?? '').join('\n');
}

async function seen(text) {
  await until(async () => (await screen()).includes(text), `TUI did not display: ${text}`);
}

function keys(value) {
  assert(exitCode === undefined, 'Owned TUI exited before input.');
  child.write(value);
}

async function palette(title) {
  keys('\x10');
  await seen('Search commands');
  keys(title);
  await until(async () => (await screen()).split('\n').some(row => row.includes(title) && row.includes('Images')), `Palette action was not ready: ${title}`);
  screenshots.push({ stage: `${title}: palette`, screen: await screen() });
}

try {
  await host.start();
  const { workspace, env } = host;
  host.stage = 'production plugin loading';
  await host.configure({ defaultMode: 'off', apiKey: token });
  await host.checkPlugin();
  assert.equal((await api('/api/credential')).data.length, 0);
  const model = { providerID, id: 'synthetic' };
  const session = (await api('/api/session', 'POST', {
    title: 'Synthetic palette draft test', location: { directory: workspace }, model,
  })).data.id;
  const sessionPath = `/api/session/${session}`;
  const [history, context, inbox, providers] = await Promise.all([
    api(`${sessionPath}/message`), api(`${sessionPath}/context`), api(`${sessionPath}/inbox`), api('/api/provider'),
  ]);
  host.stage = 'actual TUI startup';
  const tuiURL = await listen(relay);
  terminal = new Terminal({ cols: 120, rows: 36, allowProposedApi: true, scrollback: 0 });
  child = pty.spawn(executable, ['--server', tuiURL, '--session', session, workspace], { cols: 120, rows: 36, cwd: workspace, env, name: 'xterm-256color' });
  exited = new Promise(done => child.onExit(event => { exitCode = event.exitCode; done(event.exitCode); }));
  terminal.onData(value => { if (exitCode === undefined) child.write(value); });
  child.onData(value => {
    recording += value;
    rendered = rendered.then(() => new Promise(done => terminal.write(value, done)));
  });
  await seen('Synthetic palette draft test');
  host.stage = 'palette registration readiness';
  await palette('Use ChatGPT subscription');
  keys('\x1b');
  await until(async () => !(await screen()).includes('Use ChatGPT subscription'), 'Palette did not close.');
  const draft = 'IMAGE_DRAFT_SENTINEL_8a27 Keep this drafted prompt unsent.';
  keys(draft);
  await seen(draft);
  const draftLine = (await screen()).split('\n').find(line => line.includes(draft));
  screenshots.push({ stage: 'draft before actions', screen: await screen() });
  const selectedModel = (await api(sessionPath)).data.model;
  assert.equal(selectedModel.providerID, model.providerID);
  assert.equal(selectedModel.id, model.id);
  const assertUnchanged = async () => {
    assert.deepEqual(await api(`${sessionPath}/message`), history, 'Palette action changed message history.');
    assert.deepEqual(await api(`${sessionPath}/context`), context, 'Palette action changed model context.');
    assert.deepEqual(await api(`${sessionPath}/inbox`), inbox, 'Palette action queued a prompt.');
    assert.deepEqual((await api(sessionPath)).data.model, selectedModel, 'Palette action changed the session provider/model.');
    assert.deepEqual(await api('/api/provider'), providers, 'Palette action changed providers.');
    assert.equal((await api('/api/credential')).data.length, 0, 'Palette action saved credentials.');
    assert.equal(requests, 0, 'Palette action made a model/image request.');
  };
  const actions = [
    ['Image tools status', 'off'],
    ['Use ChatGPT subscription', 'chatgpt'], ['Image tools status', 'chatgpt'],
    ['Use paid OpenAI API', 'api'], ['Image tools status', 'api'],
    ['Disable image tools', 'off'], ['Image tools status', 'off'],
  ];
  const labels = { off: 'Off', chatgpt: 'ChatGPT subscription', api: 'Paid OpenAI API' };
  for (const [title, mode] of actions) {
    if (title === 'Use paid OpenAI API') {
      host.stage = 'TUI event stream reconnect before paid mode';
      const previous = tuiEventStream;
      assert(previous && !previous.destroyed, 'TUI event stream was not open.');
      previous.destroy();
      await until(() => tuiEventStream !== previous && !tuiEventStream.destroyed, 'TUI did not reconnect to the event stream.');
    }
    host.stage = `${title} (${mode})`;
    const expectedToast = `${labels[mode]} (default: Off)`;
    await until(async () => !(await screen()).includes(expectedToast), 'Previous matching toast did not clear.');
    const before = statuses.length;
    await palette(title);
    keys('\r');
    await until(() => statuses.length > before, `${title} emitted no status event.`);
    assert.equal(statuses.length, before + 1, 'Palette action emitted duplicate status events.');
    host.checkStatus(before, { sessionID: session, mode, defaultMode: 'off' });
    await seen(expectedToast);
    await until(async () => {
      const text = await screen();
      return !text.includes(title) && text.split('\n').includes(draftLine);
    }, `${title} did not close the palette and preserve the exact draft row.`);
    screenshots.push({ stage: `${host.stage}: preserved draft`, screen: await screen() });
    await assertUnchanged();
  }
  host.stage = 'draft remains editable without submission';
  keys(' STILL_UNSENT');
  await seen(`${draft} STILL_UNSENT`);
  screenshots.push({ stage: host.stage, screen: await screen() });
  await assertUnchanged();
  assert.equal(statuses.length, actions.length);
  assert.equal(new Set(statuses.map(event => event.id)).size, actions.length, 'Status events were not fresh.');
  assert(!recording.includes(token), 'Terminal output exposed the plugin key.');
  host.checkHealth();
  passed = true;
} catch (error) {
  console.error(`SYNTHETIC ONLY — TUI smoke failed during ${host.stage}: ${error.message}`);
  process.exitCode = 1;
} finally {
  if (terminal) await cleanup(async () => screenshots.push({ stage: 'before cleanup', screen: await bounded(screen(), 'Final screen decoding timed out.') }));
  if (child) await cleanup(async () => {
    const timer = setTimeout(() => child.kill(), 8000);
    try {
      if (exitCode === undefined) child.write('\x03\x03');
      const code = await bounded(exited, 'Owned TUI did not exit.');
      if (passed && code !== 0) throw new SmokeError(`Owned TUI did not exit cleanly (${code}).`);
      await bounded(rendered, 'Terminal decoding did not finish.');
    } finally {
      clearTimeout(timer);
      child.kill();
    }
  });
  if (terminal) await cleanup(async () => terminal.dispose());
  await cleanup(() => closeServer(relay));
  await host.close();
  const artifacts = join(repository, 'output', 'tui-smoke');
  await cleanup(async () => {
    await mkdir(artifacts, { recursive: true });
    await writeFile(join(artifacts, 'terminal.log'), recording);
    await writeFile(join(artifacts, 'screens.json'), JSON.stringify(screenshots, null, 2));
    await writeFile(join(artifacts, 'host.log'), host.output);
  });
}

if (passed && !process.exitCode) console.log(`SYNTHETIC ONLY — actual OpenCode ${host.version} TUI: Ctrl+P selected ChatGPT subscription, paid OpenAI API, and off; status checked in each mode. Fresh session-scoped events/toasts for all seven actions across an event stream reconnect; draft preserved and editable. No model/image requests, provider/model changes, history/context/inbox changes or saved credentials. Owned TUI/host and temporary state cleaned up. Screens and raw VT: output/tui-smoke/.`);
