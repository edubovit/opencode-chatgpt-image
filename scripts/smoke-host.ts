import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { isDeepStrictEqual } from 'node:util';

export const repository = resolve(dirname(fileURLToPath(import.meta.url)), '..');
export const executable = process.env.OPENCODE_BIN ?? (process.platform === 'win32'
  ? join(dirname(process.execPath), 'node_modules', '@opencode', 'cli', 'bin', 'opencode.exe')
  : 'opencode');
export const providerID = 'image-smoke-fixture';
const statusType = 'rpc.opencode-chatgpt-image.toggle.status';
const guardID = 'synthetic-image-network';
export const pluginID = 'opencode-chatgpt-image';

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type ObjectValue = { [key: string]: Json };
export type CommandError = 'CommandNotFoundError' | 'CommandExecutionError';
type HostOptions = {
  kind: 'server' | 'tui';
  pluginDirectory: string;
  media?: boolean;
  network: { token: string; account: string; oauthToken?: string; attachmentPNGs?: string[]; nestedTarget?: string };
};

export class SmokeError extends Error {}

export function check(value: unknown, message: string): asserts value {
  if (!value) throw new SmokeError(message);
}

export function object(value: Json | undefined): ObjectValue {
  check(value && typeof value === 'object' && !Array.isArray(value), 'Expected an API object.');
  return value;
}

export function array(value: Json | undefined): Json[] {
  check(Array.isArray(value), 'Expected an API array.');
  return value;
}

export async function tempDirectory(prefix: string): Promise<string> {
  const base = join(tmpdir(), 'opencode');
  await mkdir(base, { recursive: true });
  return mkdtemp(join(base, prefix));
}

export async function listen(server: Server): Promise<string> {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  check(address && typeof address === 'object', 'Synthetic server did not listen.');
  return `http://127.0.0.1:${address.port}`;
}

export async function bounded<T>(promise: Promise<T>, message: string, timeout = 12_000): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([promise, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new SmokeError(message)), timeout);
    })]);
  } finally {
    clearTimeout(timer);
  }
}

export async function closeServer(server: Server): Promise<void> {
  if (!server.listening) return;
  const closed = once(server, 'close');
  server.close();
  server.closeAllConnections();
  await bounded(closed, 'Synthetic server did not close.');
}

// A cleanup failure must not skip the remaining owned resources or report success.
export async function cleanup(task: () => Promise<unknown>): Promise<void> {
  try {
    await task();
  } catch (error) {
    process.exitCode = 1;
    console.error(`Smoke cleanup failed.${error instanceof SmokeError ? ` ${error.message}` : ''}`);
  }
}

function isolatedEnvironment(root: string, password: string, tui: boolean): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'COMSPEC', 'PATHEXT', 'OS', 'PROCESSOR_ARCHITECTURE']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return {
    ...env,
    HOME: join(root, 'home'), USERPROFILE: join(root, 'home'), OPENCODE_TEST_HOME: join(root, 'home'),
    XDG_CONFIG_HOME: join(root, 'config'), XDG_DATA_HOME: join(root, 'data'), XDG_CACHE_HOME: join(root, 'cache'), XDG_STATE_HOME: join(root, 'state'),
    APPDATA: join(root, 'appdata'), LOCALAPPDATA: join(root, 'localappdata'), ProgramData: join(root, 'programdata'),
    TEMP: join(root, 'temp'), TMP: join(root, 'temp'), TMPDIR: join(root, 'temp'),
    OPENCODE_CONFIG_DIR: join(root, 'config'),
    OPENCODE_CONFIG_PROJECT_DISABLE: 'true', OPENCODE_DISABLE_CLAUDE_CODE: 'true', OPENCODE_DISABLE_MODELS_FETCH: 'true',
    OPENCODE_DISABLE_FFF: 'true', OPENCODE_PASSWORD: password,
    OPENCODE_LOG_LEVEL: 'ERROR', OPENCODE_DB: join(root, 'data', 'smoke.db'),
    ...(tui ? { LANG: 'C.UTF-8', TERM: 'xterm-256color' } : {}),
  };
}

function syntheticConfig(origin: string, { kind, network, media }: HostOptions) {
  const images = kind === 'server';
  const models: ObjectValue = {
    synthetic: { capabilities: { tools: true, input: images ? ['text', 'image'] : ['text'], output: ['text'] }, limit: { context: 100_000, output: 4096 } },
  };
  const permissions = [{ action: '*', resource: '*', effect: 'deny' }];
  if (images) {
    models['synthetic-image'] = {
      type: 'image', package: '@opencode/ai/providers/openai-compatible/images',
      capabilities: { tools: false, input: ['text', 'image'], output: ['image'] },
    };
    permissions.push(
      ...['generate_image', 'read', 'edit'].map(action => ({ action, resource: '*', effect: 'allow' })),
      { action: 'chatgpt_image', resource: 'gpt-image-2', effect: 'allow' },
      { action: 'openai_image', resource: 'gpt-image-2.6-sunburst', effect: 'allow' },
      { action: 'openai_image', resource: 'gpt-6-astra', effect: 'allow' },
    );
  }
  return {
    $schema: 'https://opencode.ai/config.json',
    ...(media && { experimental: { media_blob: true, session_asset: true } }),
    plugins: [
      '-opencode.provider.ollama', '-opencode.provider.lmstudio', '-opencode.provider.vllm',
      { package: pathToFileURL(join(repository, 'tests/fixtures/network')).href, options: { ...network, origin, expectedModeration: media ? 'auto' : 'low' } },
    ],
    model: `${providerID}/synthetic`,
    providers: {
      [providerID]: {
        package: '@opencode/ai/providers/openai-compatible',
        settings: { baseURL: `${origin}/v1`, apiKey: 'synthetic-model-key', encoding: 'none', transport: 'http' },
        models,
      },
    },
    policies: [
      { action: 'provider.use', resource: '*', effect: 'deny' },
      { action: 'provider.use', resource: providerID, effect: 'allow' },
      { action: 'tool.use', resource: 'edit:deny-policy.png', effect: 'deny' },
    ],
    permissions, snapshots: false, formatter: false, compaction: { auto: false }, warming: false,
  };
}

export class SmokeHost {
  readonly providerServer = createServer();
  readonly statuses: ObjectValue[] = [];
  readonly deadline = AbortSignal.timeout(120_000);
  private readonly eventAbort = new AbortController();
  private readonly password = `synthetic-${randomUUID()}`;
  private readonly authorization = `Basic ${Buffer.from(`opencode:${this.password}`).toString('base64')}`;
  private readonly options: HostOptions;
  private child?: ReturnType<typeof spawn>;
  private eventTask?: Promise<void>;
  private eventConnected = false;
  private failure?: string;
  private root = '';
  private origin = '';
  stage = 'prepare';
  version = '';
  url = '';
  output = '';
  workspace = '';
  env: NodeJS.ProcessEnv = {};

  constructor(options: HostOptions) {
    this.options = options;
  }

  async start(): Promise<void> {
    const { devDependencies } = JSON.parse(await readFile(join(repository, 'package.json'), 'utf8'));
    this.version = devDependencies['@opencode/plugin'];
    for (const name of ['@opencode/plugin', '@opencode/ai']) {
      const manifest = JSON.parse(await readFile(join(repository, 'node_modules', name, 'package.json'), 'utf8'));
      check(manifest.version === this.version && devDependencies[name] === this.version, `${name} differs from the pinned SDK version.`);
    }
    const tui = this.options.kind === 'tui';
    const root = await tempDirectory(tui ? 'image-tui-smoke-' : 'image-synthetic-smoke-');
    this.root = root;
    this.workspace = join(root, 'workspace');
    this.env = isolatedEnvironment(root, this.password, tui);
    await Promise.all(['workspace', 'home', 'config', 'data', 'state', 'cache', 'temp', 'programdata', 'appdata', 'localappdata'].map(name => mkdir(join(root, name))));
    this.origin = await listen(this.providerServer);
    await this.configure();

    this.stage = 'private host startup';
    const child = spawn(executable, ['serve', '--hostname', '127.0.0.1', '--port', '0'], {
      cwd: this.workspace, env: this.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true,
    });
    this.child = child;
    child.on('error', () => this.fail(`Could not start OpenCode. Set OPENCODE_BIN to the installed ${this.version} executable.`));
    const capture = (chunk: Buffer) => {
      this.output = (this.output + chunk.toString()).slice(-128 * 1024);
      this.url ||= this.output.match(/server listening on (http:\/\/127\.0\.0\.1:\d+)/)?.[1] ?? '';
    };
    child.stdout.on('data', capture);
    child.stderr.on('data', capture);
    await this.until(() => Boolean(this.url), 'Private host startup timed out.');

    this.stage = 'host identity and isolation';
    const info = object(await this.api('/api/info'));
    check(info.version === this.version, `Smoke harness requires installed OpenCode ${this.version}.`);
    check(info.pid === child.pid, 'Private host identity does not match the owned process.');
    const temporary = object(info.paths).tmp;
    check(typeof temporary === 'string' && resolve(temporary).startsWith(root + sep), 'Private host temporary directory was not isolated.');
    this.stage = 'public status event subscription';
    this.eventTask = this.subscribe();
    await this.until(() => this.eventConnected, 'Private host status event subscription did not become ready.');
    this.stage = 'network fixture loading before production plugin';
    await this.until(async () => {
      const plugins = await this.plugins();
      check(!plugins.some(plugin => plugin.id === pluginID), 'Production plugin loaded before the native availability check.');
      check(!plugins.some(plugin => plugin.id === guardID && object(plugin.state).status === 'failed'), 'Synthetic network guard failed to load.');
      return this.guardActive(plugins);
    }, 'Synthetic network guard did not load.');
    await this.checkModels();
  }

  async configure(options?: object | '-opencode.tool.image-generate', identity?: 'oidc' | 'command'): Promise<void> {
    check(this.root && this.origin, 'Private host configuration requires an isolated directory and a listening provider.');
    const config = syntheticConfig(this.origin, this.options);
    const plugins: (string | object)[] = [...config.plugins];
    if (typeof options === 'string') plugins.push(options);
    else if (options) plugins.push({ package: pathToFileURL(this.options.pluginDirectory).href, options });
    const company = identity === 'oidc'
      ? { type: 'oidc', name: 'Synthetic SSO', issuer: this.origin, client_id: 'synthetic-only' }
      : { type: 'command', name: 'Synthetic command', command: ['synthetic-must-never-run'] };
    await writeFile(join(this.root, 'config', 'opencode.json'), JSON.stringify({
      ...config, plugins,
      ...(identity && { identities: { company }, providers: { ...config.providers, openai: { identity: 'company' } } }),
    }));
  }

  async plugins(): Promise<ObjectValue[]> {
    const plugins = array(object(await this.api('/api/plugin')).data).map(object);
    check(plugins.every(plugin => object(plugin.source).type === 'builtin' || plugin.id === guardID || plugin.id === pluginID),
      'Unexpected external plugin loaded in the private host.');
    return plugins;
  }

  private guardActive(plugins: ObjectValue[]): boolean {
    return plugins.some(plugin => plugin.id === guardID && object(plugin.state).status === 'active');
  }

  async checkPlugin(): Promise<void> {
    await this.until(async () => {
      const plugins = await this.plugins();
      return this.guardActive(plugins) && plugins.some(plugin => plugin.id === pluginID
        && object(plugin.state).status === 'active' && object(plugin.features).tui === true);
    }, 'Production plugin, TUI companion or synthetic network guard was not active.');
    await this.checkModels();
  }

  private async checkModels(): Promise<void> {
    const models = array(object(await this.api('/api/model?types=chat&types=image')).data).map(object);
    const images = this.options.kind === 'server';
    check(models.length === (images ? 2 : 1) && models.every(model => model.providerID === providerID)
      && models.some(model => model.id === 'synthetic') && (!images || models.some(model => model.id === 'synthetic-image' && model.type === 'image')),
      'Private host did not isolate the synthetic model provider.');
  }

  fail(message: string): void {
    this.failure ??= message;
  }

  checkHealth(): void {
    this.deadline.throwIfAborted();
    if (this.failure) throw new SmokeError(this.failure);
    check(!this.child || (this.child.exitCode === null && this.child.signalCode === null), 'Private host exited unexpectedly.');
  }

  async until(condition: () => boolean | Promise<boolean>, message: string): Promise<void> {
    const end = Date.now() + (this.options.kind === 'tui' ? 25_000 : 30_000);
    while (Date.now() < end) {
      this.checkHealth();
      if (await condition()) return;
      await delay(100);
    }
    throw new SmokeError(message);
  }

  async api(path: string, method = 'GET', payload?: Json, expectedError?: CommandError): Promise<Json> {
    const response = await fetch(`${this.url}${path}`, {
      method,
      headers: { authorization: this.authorization, 'content-type': 'application/json' },
      ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
      signal: AbortSignal.any([this.deadline, AbortSignal.timeout(this.options.kind === 'tui' ? 15_000 : 45_000)]),
      redirect: 'error',
    });
    if (expectedError) {
      check(response.status === (expectedError === 'CommandNotFoundError' ? 404 : 500), `Expected ${expectedError} but received HTTP ${response.status}.`);
      const error = object(await response.json() as Json);
      check(error._tag === expectedError && error.command === 'images', 'Images command returned an unexpected error.');
      return error;
    }
    check(response.ok, `Private host API failed (${response.status}) during ${this.stage}.`);
    return response.status === 204 ? null : response.json() as Promise<Json>;
  }

  checkStatus(index: number, expected: { sessionID: string; mode: string; defaultMode: string }): void {
    const event = this.statuses[index];
    check(event && isDeepStrictEqual(event.data, expected), 'Images status event did not match the exact session mode contract.');
    const directory = object(event.location).directory;
    check(typeof directory === 'string' && resolve(directory) === this.workspace, 'Images status event was attributed to the wrong location.');
    const { token, oauthToken } = this.options.network;
    const text = JSON.stringify(event);
    check(!text.includes(token) && (!oauthToken || !text.includes(oauthToken)), 'Status event exposed a synthetic credential.');
  }

  private async subscribe(): Promise<void> {
    const { signal } = this.eventAbort;
    try {
      const response = await fetch(`${this.url}/api/event?types=${encodeURIComponent(statusType)}`, {
        headers: { authorization: this.authorization }, signal: AbortSignal.any([signal, this.deadline]), redirect: 'error',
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
          if (event.type === 'server.connected') this.eventConnected = true;
          if (event.type !== statusType) continue;
          check(this.statuses.length < 100, 'Too many image toggle status events.');
          this.statuses.push(event);
        }
      }
      if (!signal.aborted) this.fail('Status event stream ended unexpectedly.');
    } catch (error) {
      if (!signal.aborted) this.fail(error instanceof SmokeError ? error.message : 'Status event stream failed.');
    }
  }

  async close(): Promise<void> {
    this.eventAbort.abort();
    const eventTask = this.eventTask;
    if (eventTask) await cleanup(() => bounded(eventTask, 'Status subscription did not close.'));
    const child = this.child;
    if (child?.pid && child.exitCode === null && child.signalCode === null) await cleanup(async () => {
      const exited = once(child, 'exit');
      child.kill();
      await bounded(exited, 'Owned private host did not exit.');
    });
    await cleanup(() => closeServer(this.providerServer));
    if (this.root) await cleanup(() => rm(this.root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  }
}
