import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { gifFixture, svgFixture } from '../tests/fixtures/formats.ts';

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type ObjectValue = { [key: string]: Json };
type Route = 'chatgpt' | 'api';
type SessionMode = Route | 'off';
type CommandError = 'CommandNotFoundError' | 'CommandExecutionError';
type SmokePermission = { action: string; resource: string; effect?: 'allow' | 'deny' };
type Scenario = {
  operation: 'generate' | 'edit' | 'deny' | 'deny-read' | 'deny-model' | 'cancel' | 'probe' | 'catalog-reload' | 'code-mode' | 'forged' | 'stale' | 'stale-native' | 'nested' | 'inflight' | 'switched' | 'rejected' | 'foreign-attachment' | 'singular-reference' | 'null-references' | 'null-count' | 'svg' | 'gif';
  route: Route;
  requests: ObjectValue[];
  callID?: string;
  release?: () => void;
};

const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const arguments_ = process.argv.slice(2);
const mode = arguments_.includes('--api') ? 'api' : 'chatgpt';
const otherMode = mode === 'api' ? 'chatgpt' : 'api';
const directories = arguments_.filter(argument => argument !== '--api');
if (directories.length > 1 || directories.some(argument => argument.startsWith('--'))) throw new Error('Usage: smoke.ts [--api] [pluginDirectory]');
const pluginDirectory = directories[0] ? resolve(directories[0]) : repository;
const toolsByRoute = { chatgpt: 'chatgpt_image', api: 'openai_image' } as const;
const customTools = Object.values(toolsByRoute);
const toolName = toolsByRoute[mode];
const nestedProbe = 'fixture_nested_probe';
const nativeTool = 'generate_image';
const imageToolNames = [nativeTool, 'experimental_image_generate', ...customTools];
const hostVersion = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8')).dependencies['@opencode/plugin'];
const imageModel = mode === 'api' ? 'gpt-image-2.6-sunburst' : 'gpt-image-2';
const executable = process.env.OPENCODE_BIN ?? (process.platform === 'win32'
  ? join(dirname(process.execPath), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
  : 'opencode');
const tempBase = join(tmpdir(), 'opencode');
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');
// Distinct from each other and generate.png so repeated or reordered uploads fail.
const attachmentPNGs = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY/jPwPAfAAUAAf+mXJtdAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4//8/AwAI/AL+p5qgoAAAAABJRU5ErkJggg==',
];
await mkdir(tempBase, { recursive: true });
const root = await mkdtemp(join(tempBase, 'image-synthetic-smoke-'));
const workspace = join(root, 'workspace');
const configPath = join(root, 'config', 'opencode.json');
const password = `synthetic-${randomUUID()}`;
const apiKey = 'synthetic-api-key-never-live';
const oauthToken = 'synthetic-oauth-access-never-live';
const account = `synthetic-${randomUUID()}`;
const providerID = 'image-smoke-fixture';
const deadline = AbortSignal.timeout(120_000);
const scenarios = new Map<string, Scenario>();
const events: ObjectValue[] = [];
const catalogEvents: ObjectValue[] = [];
const statusEvents: ObjectValue[] = [];
const statusType = 'rpc.opencode-chatgpt-image.toggle.status';
const statusOverrides = new Map<string, SessionMode>();
const eventAbort = new AbortController();
let eventTask: Promise<void> | undefined;
let eventConnected = false;
let defaultMode: SessionMode = 'off';
let fixtureError: string | undefined;
let stage = 'prepare';
let hostOutput = '';
let host: ReturnType<typeof spawn> | undefined;
let hostURL = '';
let passed = false;
let suppressionRequired = false;
let modelRequests = 0;
let backendAttempts = 0;
let pendingImage: ServerResponse | undefined;
let attachmentHandles: string[] = [];

class SmokeError extends Error {}

function check(value: unknown, message: string): asserts value {
  if (!value) throw new SmokeError(message);
}

function visible(mode: SessionMode): string[] {
  return mode === 'off' ? [] : [toolsByRoute[mode]];
}

function hasCredential(value: Json): boolean {
  const text = JSON.stringify(value);
  return text.includes(apiKey) || text.includes(oauthToken);
}

function object(value: Json | undefined): ObjectValue {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected an API object.');
  return value;
}

function array(value: Json | undefined): Json[] {
  check(Array.isArray(value), 'Expected an API array.');
  return value;
}

function continuation({ requests, callID }: Scenario) {
  check(requests.length === 2 && callID, 'Expected one tool request and one continuation.');
  const messages = array(requests[1]!.messages).map(object);
  const index = messages.findIndex(message => message.role === 'tool' && message.tool_call_id === callID);
  check(index !== -1, 'Current tool result did not reach the immediate next model request.');
  // OpenAI-compatible Chat places tool media in a user message following the result.
  return { result: messages[index]!, media: messages[index + 1] };
}

function editPrompt() {
  let text = 'Synthetic edit fixture.';
  // The host deduplicates repeated inline mentions for the model, but retains all three file slots.
  const files = [0, 0, 1].map(index => {
    const name = `clipboard-${index + 1}.png`;
    const start = text.length + 1;
    text += ` @${name}`;
    return { uri: `data:image/png;base64,${attachmentPNGs[index]}`, name, mention: { text: `@${name}`, start, end: text.length } };
  });
  return { text, files };
}

function referenceDescription(tool: ObjectValue): string {
  const description = tool.description;
  check(typeof description === 'string' && description.length <= 2048 && !description.includes('attachment:msg_'),
    'Top-level image tool description exceeded 2048 characters or contained attachment handles.');
  check(description.includes('what to preserve') && description.includes('reference_images order'), 'Image tool lost reference-use guidance.');
  const schema = object(tool.parameters);
  check(schema.additionalProperties === false && array(schema.required).includes('prompt') && array(schema.required).includes('output_path'),
    'Enabled image tool lost its strict argument schema.');
  const references = object(object(schema.properties).reference_images);
  check(references.type === 'array' && typeof references.description === 'string', 'Image tool lost its reference_images field description.');
  return references.description;
}

async function body(request: IncomingMessage): Promise<ObjectValue> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const chunk of request) {
    length += chunk.length;
    check(length <= 4 * 1024 * 1024, 'Synthetic provider request too large.');
    chunks.push(chunk);
  }
  return object(JSON.parse(Buffer.concat(chunks).toString()) as Json);
}

function stream(response: ServerResponse, delta: ObjectValue, finish: string): void {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
  const envelope = { id: `fixture-${randomUUID()}`, object: 'chat.completion.chunk', created: 1, model: 'synthetic' };
  response.write(`data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta, finish_reason: null }] })}\n\n`);
  response.write(`data: ${JSON.stringify({ ...envelope, choices: [{ index: 0, delta: {}, finish_reason: finish }], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
  response.end('data: [DONE]\n\n');
}

const provider = createServer((request, response) => {
  void (async () => {
    if (request.method === 'GET' && request.url === '/image-release') {
      check(!pendingImage, 'Unexpected concurrent synthetic image wait.');
      pendingImage = response;
      return;
    }
    check(request.method === 'POST', 'Unexpected fixture HTTP method.');
    if (request.url?.startsWith('/v1/images/')) {
      backendAttempts++;
      fixtureError = 'Native tool dispatched to the synthetic image endpoint.';
      response.writeHead(400).end(fixtureError);
      return;
    }
    const payload = await body(request);
    if (request.url === '/image-event') {
      if (payload.operation === 'backend-attempt') {
        check(++backendAttempts <= 10, 'Too many synthetic backend attempts.');
        response.writeHead(204).end();
        return;
      }
      if (payload.operation === 'catalog-reload') {
        check(catalogEvents.length < 100, 'Too many synthetic catalog reloads.');
        catalogEvents.push(payload);
        response.writeHead(204).end();
        return;
      }
      check(events.length < 10, 'Too many synthetic backend events.');
      events.push(payload);
      response.writeHead(204).end();
      return;
    }
    check(request.url === '/v1/chat/completions', 'Unexpected synthetic provider path.');
    modelRequests++;
    const sessionID = String(request.headers['x-fixture-session']);
    const scenario = scenarios.get(sessionID);
    check(scenario, 'Unexpected synthetic model session.');
    scenario.requests.push(payload);
    check(scenario.requests.length <= 2, 'Unexpected additional synthetic model request.');
    check(!hasCredential(payload), 'A synthetic image credential reached the model request.');
    const schemas = JSON.stringify(payload.tools ?? []);
    check(!attachmentPNGs.some(data => schemas.includes(data)), 'Attachment catalog exposed base64 to tool arguments.');
    if (scenario.operation === 'foreign-attachment') check(!schemas.includes('attachment:msg_'), 'Attachment catalog leaked across sessions.');
    const callTool = (name: string, args: object) => {
      scenario.callID = `call_${randomUUID()}`;
      stream(response, {
        role: 'assistant', tool_calls: [{ index: 0, id: scenario.callID, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      }, 'tool_calls');
    };
    if (scenario.operation === 'code-mode' && scenario.requests.length === 1) {
      check(array(payload.tools).some(item => object(object(item).function).name === 'execute'), 'Catalog probe was not offered Code Mode.');
      const code = `const paths = ${JSON.stringify(imageToolNames.map(name => `tools.${name}`))}; return "image-catalog:" + paths.filter(path => search({query: path}).items.some(item => item.path === path)).join(",");`;
      callTool('execute', { code });
      return;
    }
    if (scenario.operation === 'probe' || scenario.operation === 'catalog-reload' || scenario.operation === 'code-mode') {
      stream(response, { role: 'assistant', content: 'Synthetic tool inventory probe completed.' }, 'stop');
      return;
    }
    const imageTools = registeredImageTools(payload);
    if (scenario.operation === 'stale-native' && scenario.requests.length === 1) {
      check(isDeepStrictEqual(imageTools, [nativeTool]), 'Held request did not capture the native image tool.');
      scenario.release = () => callTool(nativeTool, { prompt: 'synthetic native image', model: `${providerID}/synthetic-image`, path: 'stale-native.png' });
      return;
    }
    const selected = statusOverrides.get(sessionID) ?? defaultMode;
    check(isDeepStrictEqual(imageTools, visible(selected)), `Unexpected image tools for ${scenario.operation} request ${scenario.requests.length}: ${JSON.stringify(imageTools)}.`);
    const routeTool = scenario.operation === 'nested' ? nestedProbe : toolsByRoute[scenario.route];
    if (scenario.requests.length === 1) {
      const tool = array(payload.tools).map(item => object(object(item).function)).find(item => item.name === routeTool);
      check(scenario.operation === 'forged' ? !tool : tool, 'Synthetic model did not receive the expected image schema.');
      if (scenario.operation === 'edit') {
        const user = array(payload.messages).map(object).findLast(message => message.role === 'user' && Array.isArray(message.content));
        const images = array(user?.content).map(object).filter(part => part.type === 'image_url').map(part => object(part.image_url).url);
        check(isDeepStrictEqual(images, attachmentPNGs.map(data => `data:image/png;base64,${data}`)), 'Repeated inline mention did not yield two distinct model images.');
        const description = referenceDescription(tool!);
        attachmentHandles = description.match(/attachment:msg_[A-Za-z0-9_-]+:[1-9][0-9]*/g) ?? [];
        check(attachmentHandles.length === 2 && attachmentHandles[0]!.endsWith(':1') && attachmentHandles[1] === attachmentHandles[0]!.replace(/:1$/, ':3'),
          'Deduplicated reference_images catalog did not preserve the original message slots 1 and 3.');
      }
      const args = scenario.operation === 'nested' ? {} : {
        prompt: scenario.operation === 'cancel' ? 'synthetic cancellation' : scenario.operation === 'inflight' ? 'synthetic inflight' : scenario.operation === 'rejected' ? 'synthetic rejection' : 'synthetic image',
        output_path: `${scenario.operation}.${['svg', 'gif'].includes(scenario.operation) ? scenario.operation : 'png'}`,
        ...(['svg', 'gif'].includes(scenario.operation) ? { output_format: scenario.operation, complexity: 'low', size: 'auto', ...(scenario.operation === 'gif' ? { frame_count: 2, frame_duration_ms: 200 } : { svg_model: 'gpt-6-astra' }) } : {}),
        ...(scenario.operation === 'edit' && scenario.route === 'api' ? { complexity: 'low' } : {}),
        ...(scenario.operation === 'edit' ? { reference_images: [...attachmentHandles, 'generate.png'], background: 'transparent' } : {}),
        ...(scenario.route === 'api' && ['edit', 'foreign-attachment', 'deny-read'].includes(scenario.operation) ? { moderation: null } : {}),
        ...(scenario.operation === 'deny' ? { output_path: 'restricted/deny.png' } : {}),
        ...(scenario.operation === 'deny-read' ? { reference_images: ['restricted/reference.png'] } : {}),
        ...(scenario.operation === 'foreign-attachment' ? { reference_images: [attachmentHandles[0]!] } : {}),
        ...(scenario.operation === 'singular-reference' ? { reference_image: 'reference.png' } : {}),
        ...(scenario.operation === 'null-references' ? { reference_images: null } : {}),
        ...(scenario.operation === 'null-count' ? { n: null } : {}),
      };
      if (scenario.operation === 'stale') scenario.release = () => callTool(routeTool, args);
      else callTool(routeTool, args);
      return;
    }
    stream(response, { role: 'assistant', content: 'Synthetic fixture completed.' }, 'stop');
  })().catch(error => {
    fixtureError = error instanceof SmokeError ? error.message : 'Synthetic provider rejected an unexpected request.';
    response.writeHead(500).end('Synthetic fixture contract failed.');
  });
});

async function api(path: string, method = 'GET', payload?: Json, expectedError?: CommandError): Promise<Json> {
  const response = await fetch(`${hostURL}${path}`, {
    method,
    headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`, 'content-type': 'application/json' },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.any([deadline, AbortSignal.timeout(45_000)]),
    redirect: 'error',
  });
  if (expectedError) {
    check(response.status === (expectedError === 'CommandNotFoundError' ? 404 : 500), `Expected ${expectedError} but received HTTP ${response.status}.`);
    const error = object(await response.json() as Json);
    check(error._tag === expectedError && error.command === 'images' && !hasCredential(error), 'Images command returned an unexpected error.');
    return error;
  }
  check(response.ok, `Private host API failed (${response.status}) during ${stage}.`);
  if (response.status === 204) return null;
  return response.json() as Promise<Json>;
}

async function subscribeStatuses(): Promise<void> {
  try {
    const response = await fetch(`${hostURL}/api/event?types=${encodeURIComponent(statusType)}`, {
      headers: { authorization: `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}` },
      signal: AbortSignal.any([eventAbort.signal, deadline]), redirect: 'error',
    });
    check(response.ok && response.body, 'Private host status event subscription failed.');
    let buffered = '';
    for await (const chunk of response.body.pipeThrough(new TextDecoderStream())) {
      buffered += chunk;
      check(buffered.length < 1024 * 1024, 'Status event stream exceeded the buffer bound.');
      let end: number;
      while ((end = buffered.indexOf('\n')) >= 0) {
        const line = buffered.slice(0, end).trimEnd();
        buffered = buffered.slice(end + 1);
        if (!line.startsWith('data:')) continue;
        const event = object(JSON.parse(line.slice(5).trim()) as Json);
        if (event.type === 'server.connected') eventConnected = true;
        if (event.type !== statusType) continue;
        check(statusEvents.length < 100, 'Too many image toggle status events.');
        statusEvents.push(event);
      }
    }
    if (!eventAbort.signal.aborted) fixtureError = 'Status event stream ended unexpectedly.';
  } catch (error) {
    if (!eventAbort.signal.aborted) fixtureError = error instanceof SmokeError ? error.message : 'Status event stream failed.';
  }
}

async function eventually(condition: () => boolean | Promise<boolean>, message: string, milliseconds = 30_000): Promise<void> {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) {
    deadline.throwIfAborted();
    check(!fixtureError, fixtureError ?? 'Fixture failed.');
    check(!host || host.exitCode === null, 'Private host exited unexpectedly.');
    if (await condition()) return;
    await delay(100);
  }
  throw new SmokeError(message);
}

async function context(sessionID: string): Promise<ObjectValue[]> {
  return array(object(await api(`/api/session/${sessionID}/context`)).data).map(object);
}

async function absent(path: string): Promise<void> {
  await readFile(join(workspace, path)).then(
    () => { throw new SmokeError(`Unexpected output: ${path}.`); },
    error => { check(error.code === 'ENOENT', `Could not verify absence of ${path}.`); },
  );
}

function registeredImageTools(payload: ObjectValue): Json[] {
  return array(payload.tools ?? []).map(tool => object(object(tool).function).name ?? null).filter(name => typeof name === 'string' && imageToolNames.includes(name)).sort();
}

async function toolState(sessionID: string, expected: string = toolName): Promise<ObjectValue> {
  const messages = await context(sessionID);
  const tools = messages.filter(message => message.type === 'assistant').flatMap(message => array(message.content)).map(object);
  const tool = tools.findLast(part => part.type === 'tool');
  check(tool?.name === expected && tool.id === scenarios.get(sessionID)?.callID, `Latest tool invocation was not the current ${expected} call.`);
  check(!hasCredential(tool), 'Stored tool invocation exposed a synthetic credential.');
  return object(tool.state);
}

async function runScenario(sessionID: string, operation: Scenario['operation'], route: Route = mode, whileHeld?: () => Promise<void>): Promise<Scenario> {
  const scenario: Scenario = { operation, route, requests: [] };
  scenarios.set(sessionID, scenario);
  const before = events.length;
  await api(`/api/session/${sessionID}/prompt`, 'POST', operation === 'edit' ? editPrompt() : { text: `Synthetic ${operation} fixture.` });
  if (operation === 'stale' || operation === 'stale-native') {
    check(whileHeld, 'Stale scenario must change the active tools.');
    await eventually(() => Boolean(scenario.release), 'Synthetic stale request did not capture the enabled tool schema.');
    await whileHeld();
    scenario.release!();
  }
  if (operation === 'inflight') {
    check(whileHeld, 'Running scenario must change the active tools.');
    await eventually(() => Boolean(pendingImage), 'Synthetic generation did not start its held response.');
    await whileHeld();
    pendingImage!.writeHead(204).end();
    pendingImage = undefined;
  }
  if (operation === 'cancel') {
    await eventually(() => events.slice(before).some(event => event.operation === 'awaiting-cancel'), 'Synthetic cancellation did not reach the image body.');
    await api(`/api/session/${sessionID}/interrupt`, 'POST', { resume: false });
  }
  await api(`/api/experimental/session/${sessionID}/wait`, 'POST');
  check(!fixtureError, fixtureError ?? 'Synthetic provider failed.');
  return scenario;
}

async function createSession(permission?: SmokePermission | SmokePermission[], parentID?: string): Promise<string> {
  const response = object(await api('/api/session', 'POST', {
    title: 'Synthetic image fixture', location: { directory: workspace }, model: { providerID, id: 'synthetic' },
    ...(parentID ? { parentID } : {}),
    ...(permission ? { permissions: (Array.isArray(permission) ? permission : [permission]).map(rule => ({ effect: 'deny', ...rule })) } : {}),
  }));
  const id = object(response.data).id;
  check(typeof id === 'string' && id.startsWith('ses'), 'Private host did not create a session.');
  return id;
}

async function command(sessionID: string, text: SessionMode | 'status' | 'on' | '', idle = true, expectedError?: CommandError): Promise<void> {
  const before = modelRequests;
  const attempts = backendAttempts;
  const statusBefore = statusEvents.length;
  const history = idle ? JSON.stringify(await context(sessionID)) : '';
  const inbox = idle ? JSON.stringify(await api(`/api/session/${sessionID}/inbox`)) : '';
  await api(`/api/session/${sessionID}/command`, 'POST', { name: 'images', text }, expectedError);
  if (!expectedError) {
    await eventually(() => statusEvents.length > statusBefore, 'Images command did not emit a public status event.');
    if (text === 'chatgpt' || text === 'api' || text === 'off') statusOverrides.set(sessionID, text);
    const event = statusEvents[statusBefore]!;
    check(isDeepStrictEqual(event.data, { sessionID, mode: statusOverrides.get(sessionID) ?? defaultMode, defaultMode }), 'Images status event did not match the exact session mode contract.');
    check(resolve(String(object(event.location).directory)) === workspace, 'Images status event was attributed to the wrong location.');
  }
  await delay(100, undefined, { signal: deadline });
  check(statusEvents.length === statusBefore + (expectedError ? 0 : 1), 'Unexpected number of image status events.');
  check(modelRequests === before && backendAttempts === attempts && !fixtureError, 'Images command triggered a provider request.');
  if (idle) {
    check(JSON.stringify(await context(sessionID)) === history, 'Images command modified the session history.');
    check(JSON.stringify(await api(`/api/session/${sessionID}/inbox`)) === inbox, 'Images command queued a model-visible message.');
  }
}

async function inventory(expected: readonly string[], reload = false, sessionID?: string, registered: readonly string[] = expected): Promise<boolean> {
  const before = catalogEvents.length;
  const probe = await runScenario(sessionID ?? await createSession(), reload ? 'catalog-reload' : 'probe');
  check(probe.requests.length === 1, 'Tool inventory probe made unexpected model requests.');
  const wanted = JSON.stringify([...expected].sort());
  const advertised = registeredImageTools(probe.requests[0]!);
  let registryMatches = true;
  if (suppressionRequired) check(!advertised.includes(nativeTool), 'Native image tool returned while the production plugin was configured.');
  if (JSON.stringify(advertised) === wanted) {
    for (const name of expected.filter(name => name === 'chatgpt_image' || name === 'openai_image')) {
      const tool = array(probe.requests[0]!.tools).map(item => object(object(item).function)).find(tool => tool.name === name);
      check(tool, 'Enabled image tool lost its schema.');
      referenceDescription(tool);
    }
  }
  if (reload) {
    check(catalogEvents.length === before + 1, 'Catalog reload fixture did not run exactly once.');
    const catalog = catalogEvents.at(-1);
    registryMatches = isDeepStrictEqual(catalog?.tools, [...registered].sort()) && catalog?.customToolsDirect === true;
    check(catalogEvents.at(-1)?.imageModelAvailable === true, 'Native image model was not available after catalog reload.');
  }
  return JSON.stringify(advertised) === wanted && registryMatches;
}

async function waitForInventory(expected: readonly string[], registered: readonly string[] = expected, sessionID?: string): Promise<void> {
  let probes = 0;
  await eventually(async () => {
    check(++probes <= 30, 'Watched config reload exceeded the bounded probe count.');
    return await inventory(expected, false, sessionID) && await inventory(expected, true, sessionID, registered);
  }, 'Watched configuration did not yield the expected image tool inventory.');
  await codeModeInventory(await createSession({ action: 'execute', resource: '*', effect: 'allow' }), expected);
}

async function codeModeInventory(session: string, expected: readonly string[]): Promise<void> {
  const scenario = await runScenario(session, 'code-mode');
  const { result } = continuation(scenario);
  for (const request of scenario.requests) {
    check(isDeepStrictEqual(registeredImageTools(request), expected.filter(name => name !== nativeTool)), 'Unexpected direct image schema with Code Mode enabled.');
  }
  check(result.content === `image-catalog:${expected.includes(nativeTool) ? `tools.${nativeTool}` : ''}`, 'Code Mode search did not return the expected image catalog.');
}

async function childInventory(parentID: string, expected: readonly string[]): Promise<void> {
  const child = await createSession(undefined, parentID);
  const report: Scenario = { operation: 'probe', route: mode, requests: [] };
  scenarios.set(parentID, report);
  check(await inventory(expected, false, child), 'Child session did not use the configured default mode.');
  await eventually(() => report.requests.length > 0, 'Child completion did not wake the parent.');
  await api(`/api/experimental/session/${parentID}/wait`, 'POST');
  const messages = JSON.stringify(report.requests[0]?.messages);
  check(report.requests.length === 1 && messages.includes(child) && messages.includes('Synthetic tool inventory probe completed.'), 'Unexpected parent turn after child inventory probe.');
  check(isDeepStrictEqual(registeredImageTools(report.requests[0]!), visible(statusOverrides.get(parentID) ?? defaultMode)), 'Child changed the parent session mode.');
}

try {
  await Promise.all(['workspace', 'home', 'config', 'data', 'state', 'cache', 'temp', 'programdata', 'appdata', 'localappdata'].map(name => mkdir(join(root, name))));
  provider.listen(0, '127.0.0.1');
  await once(provider, 'listening');
  const address = provider.address();
  check(address && typeof address === 'object', 'Synthetic provider did not listen.');
  const origin = `http://127.0.0.1:${address.port}`;
  const config = {
    $schema: 'https://opencode.ai/config.json',
    plugins: [
      '-opencode.provider.ollama', '-opencode.provider.lmstudio', '-opencode.provider.vllm',
      { package: pathToFileURL(join(repository, 'tests/fixtures/network')).href, options: { origin, token: apiKey, account, attachmentPNGs, nestedTarget: toolName, ...(mode === 'chatgpt' ? { oauthToken } : {}) } },
    ],
    model: `${providerID}/synthetic`,
    providers: {
      [providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${origin}/v1`, apiKey: 'synthetic-model-key', encoding: 'none', transport: 'http' },
        models: {
          synthetic: { capabilities: { tools: true, input: ['text', 'image'], output: ['text'] }, limit: { context: 100_000, output: 4096 } },
          'synthetic-image': { type: 'image', package: '@opencode/ai/providers/openai-compatible/images', capabilities: { tools: false, input: ['text', 'image'], output: ['image'] } },
        },
      },
    },
    policies: [{ action: 'provider.use', resource: '*', effect: 'deny' }, { action: 'provider.use', resource: providerID, effect: 'allow' }],
    permissions: [
      { action: '*', resource: '*', effect: 'deny' },
      ...[nativeTool, 'read', 'edit'].map(action => ({ action, resource: '*', effect: 'allow' })),
      { action: 'chatgpt_image', resource: 'gpt-image-2', effect: 'allow' },
      { action: 'openai_image', resource: 'gpt-image-2.6-sunburst', effect: 'allow' },
      { action: 'openai_image', resource: 'gpt-6-astra', effect: 'allow' },
    ],
    snapshots: false, formatter: false, compaction: { auto: false }, warming: false,
  };
  await writeFile(configPath, JSON.stringify(config));
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OPENCODE_TEST_HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
    APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), ProgramData: join(root, 'programdata'),
    TEMP: join(root, 'temp'), TMP: join(root, 'temp'), TMPDIR: join(root, 'temp'),
    OPENCODE_CONFIG_DIR: join(root, 'config'),
    OPENCODE_CONFIG_PROJECT_DISABLE: 'true', OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_FFF: 'true', OPENCODE_PASSWORD: password,
    OPENCODE_LOG_LEVEL: 'ERROR',
    OPENCODE_DB: join(root, 'data', 'smoke.db'),
  });
  stage = 'private host startup';
  host = spawn(executable, ['serve', '--hostname', '127.0.0.1', '--port', '0'], { cwd: workspace, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  host.on('error', () => { fixtureError = `Could not start OpenCode. Set OPENCODE_BIN to the installed ${hostVersion} executable.`; });
  const capture = (chunk: Buffer) => {
    hostOutput = (hostOutput + chunk.toString()).slice(-128 * 1024);
    hostURL ||= hostOutput.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? '';
  };
  host.stdout?.on('data', capture);
  host.stderr?.on('data', capture);
  await eventually(() => Boolean(hostURL), 'Private host startup timed out.');
  stage = 'host version';
  const info = object(await api('/api/info'));
  check(info.version === hostVersion, `Smoke harness requires installed OpenCode ${hostVersion}.`);
  check(info.pid === host.pid, 'Private host identity does not match the owned process.');
  const temporary = object(info.paths).tmp;
  check(typeof temporary === 'string' && resolve(temporary).startsWith(root + sep), 'Private host temporary directory was not isolated.');
  stage = 'public status event subscription';
  eventTask = subscribeStatuses();
  await eventually(() => eventConnected, 'Private host status event subscription did not become ready.');
  stage = 'network fixture loading before production plugin';
  let plugins: ObjectValue[] = [];
  await eventually(async () => {
    plugins = array(object(await api('/api/plugin')).data).map(object);
    return plugins.some(plugin => plugin.id === 'synthetic-image-network') || plugins.some(plugin => object(plugin.state).status === 'failed');
  }, 'Network fixture plugin inventory did not become ready.');
  check(plugins.some(plugin => plugin.id === 'synthetic-image-network' && object(plugin.state).status === 'active'), 'Synthetic network guard did not load.');
  check(!plugins.some(plugin => plugin.id === 'opencode-chatgpt-image'), 'Production plugin loaded before the native availability check.');
  check(plugins.every(plugin => object(plugin.source).type === 'builtin' || ['synthetic-image-network', 'opencode-chatgpt-image'].includes(String(plugin.id))), 'Unexpected external plugin loaded in the private host.');
  const models = array(object(await api('/api/model?types=chat&types=image')).data).map(object);
  check(models.length === 2 && models.every(model => model.providerID === providerID)
    && models.some(model => model.id === 'synthetic') && models.some(model => model.id === 'synthetic-image' && model.type === 'image'), 'Private host did not isolate the synthetic chat/image model provider.');
  stage = 'native image tool available before plugin registration';
  await waitForInventory([nativeTool]);
  stage = 'production plugin registration suppresses native image tool';
  const pluginEntry = { package: pathToFileURL(pluginDirectory).href, options: { defaultMode: 'off', apiKey, defaults: { moderation: 'low' } } };
  const nativeSession = await createSession();
  const heldNative = await runScenario(nativeSession, 'stale-native', mode, async () => {
    await writeFile(configPath, JSON.stringify({ ...config, plugins: [...config.plugins, pluginEntry] }));
    await waitForInventory([], customTools);
  });
  const native = await toolState(nativeSession, nativeTool);
  check(heldNative.requests.length === 2 && native.status === 'error' && String(object(native.error).message).includes('Native image generation is disabled'),
    'The execute.before veto did not reject the captured native image call after activation.');
  check(Number(backendAttempts) === 0, 'Captured native call reached an image backend.');
  await absent('stale-native.png');
  suppressionRequired = true;
  plugins = array(object(await api('/api/plugin')).data).map(object);
  check(plugins.some(plugin => plugin.id === 'opencode-chatgpt-image' && object(plugin.state).status === 'active'
    && object(plugin.features).tui === true), 'Production plugin or its TUI companion was not discovered.');
  if (mode === 'chatgpt') {
    stage = 'synthetic OAuth fixture';
    const credential = object(object(await api('/api/credential', 'POST', {
      integrationID: 'openai', label: 'Synthetic smoke only', activate: false,
      value: { type: 'oauth', methodID: 'chatgpt-browser', access: oauthToken, refresh: 'synthetic-no-refresh', expires: Date.now() + 365 * 86400_000, metadata: { accountID: account } },
    })).data);
    check(typeof credential.id === 'string', 'Synthetic credential was not created.');
    await api(`/api/credential/${credential.id}/activate`, 'POST');
  } else {
    stage = 'API-only credential isolation';
    check(array(object(await api('/api/credential')).data).length === 0, 'API smoke must not have saved OAuth or API credentials.');
  }
  stage = 'new sessions default off and local command feedback';
  const session = await createSession({ action: 'execute', resource: '*', effect: 'allow' });
  const otherSession = await createSession();
  check(await inventory([], false, session) && await inventory([], false, otherSession), 'A new session advertised an image tool.');
  await command(session, '');
  await command(otherSession, 'status');
  stage = 'switch directly in both directions without reloading configuration';
  for (const next of [mode, otherMode, mode] as const) {
    await command(session, next);
    await codeModeInventory(session, visible(next));
  }
  await command(session, 'on', true, 'CommandExecutionError');
  await command(session, 'status');
  check(await inventory([toolName], false, session), 'The removed /images on action changed the mode.');
  check(await inventory([], false, otherSession) && await inventory([]), 'Switching modes affected a different or new session.');
  await childInventory(session, []);
  stage = 'off rejects a forged hidden call';
  await command(session, 'off');
  check(await inventory([], false, session), 'Disabling images retained an image schema.');
  await runScenario(session, 'forged');
  check((await toolState(session)).status === 'error', 'A forged hidden image call was not rejected.');
  check(Number(backendAttempts) === 0, 'A forged hidden image call reached the backend.');
  await absent('forged.png');
  for (const replacement of ['off', otherMode] as const) {
    stage = `captured ${mode} call is rejected after switching to ${replacement}`;
    await command(session, mode);
    const stale = await runScenario(session, 'stale', mode, () => command(session, replacement, false));
    const state = await toolState(session);
    check(stale.requests.length === 2 && state.status === 'error' && String(object(state.error).message).includes('No image request was submitted.'), 'Captured image call did not fail at the current-mode gate.');
    check(Number(backendAttempts) === 0, 'A stale image call reached an image backend.');
    await absent('stale.png');
  }
  stage = 'a forged call to the other registered tool cannot dispatch';
  await runScenario(session, 'forged', mode);
  check((await toolState(session)).status === 'error', 'A forged cross-mode call was not rejected.');
  check(Number(backendAttempts) === 0, 'A forged cross-mode call reached an image backend.');
  await absent('forged.png');
  const nested = await createSession([{ action: nestedProbe, resource: '*', effect: 'allow' }, { action: toolName, resource: imageModel }]);
  for (const [selection, expectedError] of [
    [otherMode, `${toolName} is unavailable in session image mode "${otherMode}". No image request was submitted.`],
    [mode, `Permission denied: ${toolName}`],
  ] as const) {
    stage = `nested registry call to ${toolName} with ${selection} selected`;
    await command(nested, selection);
    const { requests } = await runScenario(nested, 'nested');
    check(requests.length === 2, 'Nested probe did not receive a tool result.');
    const state = await toolState(nested, nestedProbe);
    check(state.status === 'error' && String(object(state.error).message).includes(expectedError), 'Nested probe did not return the expected mode gate or model permission denial.');
    check(Number(backendAttempts) === 0, 'Rejected nested registry call reached an image backend.');
    await absent('nested.png');
  }
  await command(session, mode);
  await writeFile(join(workspace, 'reference.png'), png);
  for (const [operation, expectedError] of [
    ['singular-reference', 'Unknown image'],
    ['null-references', 'reference_images must contain'],
    ['null-count', 'n must be an integer'],
  ] as const) {
    if (operation === 'null-count' && mode !== 'api') continue;
    stage = `reject ${operation} before image dispatch`;
    const scenario = await runScenario(session, operation);
    const invalid = await toolState(session);
    check(Number(backendAttempts) === 0, 'Silently repaired input reached an image backend.');
    check(scenario.requests.length === 2 && invalid.status === 'error' && String(object(invalid.error).message).includes(expectedError),
      'Invalid input did not reach the image tool validator intact.');
    await absent(`${operation}.png`);
  }
  for (const operation of ['generate', 'edit'] as const) {
    stage = `synthetic ${operation}`;
    const scenario = await runScenario(session, operation);
    const { media } = continuation(scenario);
    const state = await toolState(session);
    check(state.status === 'completed', 'Production image tool did not complete.');
    check((await readFile(join(workspace, `${operation}.png`))).equals(png), 'Production output does not match the synthetic PNG.');
    const file = array(state.content).map(object).find(item => item.type === 'file');
    check(file && typeof file.uri === 'string' && file.uri.startsWith('data:image/'), 'Image attachment did not survive host normalization.');
    check(media?.role === 'user' && array(media.content).map(object).some(part => part.type === 'image_url' && object(part.image_url).url === file.uri),
      'Normalized image did not follow its tool result in the immediate next model request.');
    const metadata = object(state.metadata);
    if (mode === 'chatgpt') check(metadata.effective_model === null, 'Production result claimed an effective model.');
    check(metadata.requested_model === imageModel, 'Requested model was not preserved.');
    const reported = object(metadata.reported);
    check(reported.size === '1x1' && reported.quality === 'low' && reported.output_format === 'png'
      && reported.background === (operation === 'edit' ? 'transparent' : 'opaque'), 'Reported image settings did not survive host storage.');
    const usage = object(metadata.usage);
    check(usage.input_tokens === 7 && usage.output_tokens === 11 && usage.total_tokens === 18
      && object(usage.input_tokens_details).image_tokens === 0 && object(usage.output_tokens_details).image_tokens === 11, 'Reported usage did not survive host storage.');
    check(!JSON.stringify(metadata).includes('synthetic-unverified-model'), 'Backend model label was treated as an effective identity.');
  }
  check(events.length === 2 && events.every(event => event.mode === mode) && events[0]?.operation === 'generate' && events[1]?.operation === 'edit'
    && events[1]?.references === 3 && events[1]?.background === 'transparent', 'Generation/edit backend dispatch contract failed.');
  stage = 'reject another session attachment without fallback';
  await command(otherSession, mode);
  await runScenario(otherSession, 'foreign-attachment');
  const foreign = await toolState(otherSession);
  check(foreign.status === 'error' && String(object(foreign.error).message).includes('Attachment is unavailable in this session'), 'Foreign attachment did not fail at session lookup.');
  check(Number(backendAttempts) === 2 && events.length === 2, 'Foreign attachment reached image backend.');
  await absent('foreign-attachment.png');
  stage = 'cooperative cancellation during response body read';
  const cancelled = await createSession();
  await command(cancelled, mode);
  const beforeCancellation = backendAttempts;
  const cancellation = await runScenario(cancelled, 'cancel');
  await eventually(() => events.some(event => event.operation === 'cancelled'), 'Cancellation did not stop the response stream.');
  const cancelledState = await toolState(cancelled);
  check(cancelledState.status === 'error' && String(object(cancelledState.error).message).includes('[cancelled; dispatch; ambiguous]'), 'Host did not persist the cooperative post-dispatch cancellation error.');
  check(cancellation.requests.length === 1 && backendAttempts === beforeCancellation + 1, 'Cancellation caused an unexpected continuation or backend attempt.');
  await absent('cancel.png');
  await mkdir(join(workspace, 'restricted'));
  await writeFile(join(workspace, 'restricted/reference.png'), png);
  const absolute = (resource: string) => join(workspace, resource).replaceAll('\\', '/');
  for (const [operation, action, resource, output] of [
    ['deny', 'edit', '*', 'restricted/deny.png'],
    ['deny-model', toolName, imageModel, 'deny-model.png'],
    ['deny', 'edit', 'restricted/**', 'restricted/deny.png'],
    ['deny-read', 'read', 'restricted/**', 'deny-read.png'],
    ['deny', 'edit', absolute('restricted/deny.png'), 'restricted/deny.png'],
    ['deny-read', 'read', absolute('restricted/reference.png'), 'deny-read.png'],
  ] as const) {
    stage = `${action} permission denial for ${resource}`;
    const denied = await createSession({ action, resource });
    await command(denied, mode);
    const before: number = backendAttempts;
    await runScenario(denied, operation);
    check(backendAttempts === before, 'Permission denial reached the image backend.');
    const state = await toolState(denied);
    check(state.status === 'error' && String(object(state.error).message).includes(`Permission denied: ${action}`), 'Host did not store the expected permission denial.');
    await absent(output);
  }
  stage = 'a mode switch does not abort or reroute an already running generation';
  const beforeRunning = backendAttempts;
  const running = await runScenario(session, 'inflight', mode, () => command(session, otherMode, false));
  check(running.requests.length === 2 && (await toolState(session)).status === 'completed', 'Switching modes aborted the running generation.');
  check(backendAttempts === beforeRunning + 1 && events.at(-1)?.mode === mode, 'Running generation did not stay on its original route.');
  check((await readFile(join(workspace, 'inflight.png'))).equals(png), 'Running generation did not save its image after switching.');
  check(await inventory(visible(otherMode), false, session), 'Completing a running generation changed the new session mode.');
  stage = `same session dispatch after switching to ${otherMode}`;
  const beforeSwitch = backendAttempts;
  await runScenario(session, 'switched', otherMode);
  const switched = await toolState(session, toolsByRoute[otherMode]);
  if (mode === 'chatgpt') {
    check(switched.status === 'completed' && backendAttempts === beforeSwitch + 1 && events.at(-1)?.mode === 'api'
      && (await readFile(join(workspace, 'switched.png'))).equals(png), 'The same session did not dispatch on the newly selected API transport.');
  } else {
    check(switched.status === 'error' && String(object(switched.error).message).includes('/connect') && backendAttempts === beforeSwitch,
      'ChatGPT without OAuth did not fail locally or fell back to the API key.');
    await absent('switched.png');
  }
  stage = `same session switches back to ${mode}; a backend rejection never falls back`;
  await command(session, mode);
  const beforeRejection = backendAttempts;
  await runScenario(session, 'rejected');
  const rejected = await toolState(session);
  check(rejected.status === 'error' && String(object(rejected.error).message).includes('remote_rejected; HTTP 400')
    && backendAttempts === beforeRejection + 1 && events.at(-1)?.mode === mode, 'Rejected request retried or switched image transports.');
  await absent('rejected.png');
  if (mode === 'api') {
    for (const format of ['svg', 'gif'] as const) {
      stage = `synthetic ${format} output`;
      await runScenario(session, format);
      check((await toolState(session)).status === 'completed', `${format} tool failed.`);
      check((await readFile(join(workspace, `${format}.${format}`))).equals(format === 'svg' ? svgFixture : gifFixture), `${format} saved bytes differ.`);
    }
  }
  const backendEvents = events.length;
  let registered: readonly string[] = customTools;
  for (const [label, options, policy, nextRegistry] of [
    ['missing API key with API default', { defaultMode: 'api' }, undefined, []],
    ['corrected API key with API default', { defaultMode: 'api', apiKey }, 'api', customTools],
    ['no key with explicit ChatGPT default', { defaultMode: 'chatgpt', allowExternalReferences: true }, 'chatgpt', [toolsByRoute.chatgpt]],
    ['legacy mode rejected', { mode: 'chatgpt', apiKey }, undefined, []],
    ['unusable key with off default', { defaultMode: 'off', apiKey: '  ' }, 'off', [toolsByRoute.chatgpt]],
    ['legacy enabledByDefault rejected', { enabledByDefault: false, apiKey }, undefined, []],
    ['corrected off default and usable key', { defaultMode: 'off', apiKey }, 'off', customTools],
    ['invalid external reference option', { allowExternalReferences: 'true' }, undefined, []],
    ['corrected API default and usable key', { defaultMode: 'api', apiKey }, 'api', customTools],
    ['invalid default mode', { defaultMode: 'invalid', apiKey }, undefined, []],
    ['omitted default selects ChatGPT with usable key', { apiKey }, 'chatgpt', customTools],
  ] as const) {
    stage = `watched configuration reload: ${label}`;
    if (registered.length > 0) {
      const override = policy === 'off' || !policy ? 'chatgpt' : 'off';
      await command(session, override);
      check(await inventory(visible(override), false, session), 'Existing session did not accept the pre-reload override.');
    }
    const expected = visible(policy ?? 'off');
    const updated = { ...config, plugins: [...config.plugins, { package: pluginEntry.package, options }] };
    await writeFile(configPath, JSON.stringify(updated));
    await waitForInventory(expected, nextRegistry, session);
    statusOverrides.clear();
    defaultMode = policy ?? 'off';
    await delay(250, undefined, { signal: deadline });
    check(await inventory(expected, false, otherSession) && await inventory(expected), 'Existing or new session did not use the reloaded default.');
    const currentPlugins = array(object(await api('/api/plugin')).data).map(object);
    check(currentPlugins.some(plugin => plugin.id === 'opencode-chatgpt-image' && object(plugin.state).status === 'active'), 'Reloaded plugin did not activate successfully; stale-generation fallback may have occurred.');
    if (!policy) {
      await command(session, 'status', true, 'CommandNotFoundError');
    } else {
      await command(session, 'status');
      if (!nextRegistry.some(name => name === toolsByRoute.api)) {
        await command(session, 'api', true, 'CommandExecutionError');
        await command(session, 'status');
        check(await inventory(expected, false, session), 'Unavailable API mode changed the current schema.');
      }
    }
    check(events.length === backendEvents, 'Tool inventory reload probes dispatched an image request.');
    registered = nextRegistry;
  }
  stage = 'new and child sessions use omitted ChatGPT default despite parent off override';
  await command(session, 'off');
  check(await inventory([], false, session), 'Session off override did not override the ChatGPT default.');
  await childInventory(session, [toolsByRoute.chatgpt]);
  check(events.length === backendEvents, 'Default-policy probes dispatched an image request.');
  stage = 'plugin removal restores native image tool';
  suppressionRequired = false;
  await writeFile(configPath, JSON.stringify(config));
  await waitForInventory([nativeTool]);
  check(!array(object(await api('/api/plugin')).data).map(object).some(plugin => plugin.id === 'opencode-chatgpt-image'), 'Removed production plugin remained registered.');
  check(events.length === backendEvents, 'Native tool availability probes dispatched an image request.');
  stage = 'independent native plugin disable with production plugin absent';
  await writeFile(configPath, JSON.stringify({ ...config, plugins: [...config.plugins, '-opencode.tool.image-generate'] }));
  await waitForInventory([]);
  check(events.length === backendEvents, 'Independent disable probes dispatched an image request.');
  check(backendAttempts === events.filter(event => event.operation === 'generate' || event.operation === 'edit').length, 'A backend attempt failed the synthetic request contract.');
  if (mode === 'api') check(array(object(await api('/api/credential')).data).length === 0, 'API/reload smoke unexpectedly saved credentials.');
  check(!fixtureError, 'Synthetic fixture failed.');
  passed = true;
} catch (error) {
  console.error(`SYNTHETIC ONLY — smoke failed during ${stage}.${error instanceof SmokeError ? ` ${error.message}` : ''} Synthetic backend attempts: ${backendAttempts}.`);
  process.exitCode = 1;
} finally {
  stage = 'cleanup';
  eventAbort.abort();
  await eventTask;
  if (host && host.exitCode === null && host.signalCode === null) {
    const exited = once(host, 'exit');
    const cleanupTimeout = new AbortController();
    host.kill();
    try {
      await Promise.race([exited, delay(10_000, undefined, { signal: cleanupTimeout.signal }).then(() => { throw new Error('Owned private host did not exit.'); })]);
    } finally {
      cleanupTimeout.abort();
    }
  }
  provider.closeAllConnections();
  if (provider.listening) await new Promise<void>((done, reject) => provider.close(error => error ? reject(error) : done()));
  await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

if (passed) console.log(`SYNTHETIC ONLY — OpenCode ${hostVersion} (${mode}): same-session chatgpt/api/off switches, session/child isolation and exact public SSE status verified. Only the selected direct schema reached the model; neither custom tool leaked into Code Mode. Forged/stale calls made no image attempts; running calls kept their original route. ${mode === 'api' ? 'API ran without saved OAuth; missing ChatGPT login did not fall back.' : 'Both transports dispatched in one session with distinct synthetic credentials.'} Generation/edit, attachment continuation, permissions, cancellation and no-retry checks passed. Watched reload reset overrides; invalid config exposed no command or image tools; native suppression, removal and independent disable verified. Owned host and temporary state cleaned up. TUI pixels were not tested.`);
