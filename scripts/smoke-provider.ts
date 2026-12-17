import { randomUUID } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { isDeepStrictEqual } from 'node:util';
import { array, check, object, providerID, SmokeError, type Json, type ObjectValue, type SmokeHost } from './smoke-host.ts';

export type Route = 'chatgpt' | 'api';
export type SessionMode = Route | 'off';
export type Scenario = {
  operation: 'generate' | 'edit' | 'deny' | 'deny-read' | 'deny-model' | 'deny-policy' | 'cancel' | 'probe' | 'catalog-reload'
    | 'code-mode' | 'code-call' | 'forged' | 'stale' | 'stale-native' | 'nested' | 'inflight' | 'switched' | 'rejected'
    | 'foreign-attachment' | 'singular-reference' | 'null-references' | 'null-count' | 'svg' | 'gif' | 'identity' | 'batch';
  route: Route;
  requests: ObjectValue[];
  callID?: string;
  release?: () => void;
};

export const toolsByRoute = { chatgpt: 'chatgpt_image', api: 'openai_image' } as const;
export const customTools = Object.values(toolsByRoute);
export const nestedProbe = 'fixture_nested_probe';
export const nativeTool = 'generate_image';
const imageToolNames = [nativeTool, 'experimental_image_generate', ...customTools];
export const apiKey = 'synthetic-api-key-never-live';
export const oauthToken = 'synthetic-oauth-access-never-live';
// Distinct from each other and generate.png so repeated or reordered uploads fail.
export const attachmentPNGs = [
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAAAXNSR0IArs4c6QAAAARnQU1BAACxjwv8YQUAAAAJcEhZcwAADsMAAA7DAcdvqGQAAAANSURBVBhXY/jPwPAfAAUAAf+mXJtdAAAAAElFTkSuQmCC',
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4//8/AwAI/AL+p5qgoAAAAABJRU5ErkJggg==',
];

export function visible(mode: SessionMode): string[] {
  return mode === 'off' ? [] : [toolsByRoute[mode]];
}

export function hasCredential(value: Json): boolean {
  const text = JSON.stringify(value);
  return text.includes(apiKey) || text.includes(oauthToken);
}

export function registeredImageTools(payload: ObjectValue): Json[] {
  return array(payload.tools ?? []).map(tool => object(object(tool).function).name ?? null)
    .filter(name => typeof name === 'string' && imageToolNames.includes(name)).sort();
}

export function continuation({ requests, callID }: Scenario) {
  check(requests.length === 2 && callID, 'Expected one tool request and one continuation.');
  const messages = array(requests[1]!.messages).map(object);
  const index = messages.findIndex(message => message.role === 'tool' && message.tool_call_id === callID);
  check(index !== -1, 'Current tool result did not reach the immediate next model request.');
  // OpenAI-compatible Chat places tool media in a user message following the result.
  return { result: messages[index]!, media: messages[index + 1] };
}

export function editPrompt() {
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

export function referenceDescription(tool: ObjectValue): string {
  const description = tool.description;
  check(typeof description === 'string' && description.length <= 2048 && !description.includes('attachment:msg_'),
    'Top-level image tool description exceeded 2048 characters or contained attachment handles.');
  check(description.includes('what to preserve') && description.includes('reference_images order'), 'Image tool lost reference-use guidance.');
  const schema = object(tool.parameters);
  check(!JSON.stringify(tool).includes('moderation'), 'Image schema exposed the config-only moderation setting.');
  check(schema.additionalProperties === false && array(schema.required).includes('prompt') && array(schema.required).includes('output_path'),
    'Enabled image tool lost its strict argument schema.');
  const references = object(object(schema.properties).reference_images);
  check(references.type === 'array' && typeof references.description === 'string', 'Image tool lost its reference_images field description.');
  return references.description;
}

function editHandles(payload: ObjectValue, tool: ObjectValue): string[] {
  const user = array(payload.messages).map(object).findLast(message => message.role === 'user' && Array.isArray(message.content));
  const images = array(user?.content).map(object).filter(part => part.type === 'image_url').map(part => object(part.image_url).url);
  check(isDeepStrictEqual(images, attachmentPNGs.map(data => `data:image/png;base64,${data}`)), 'Repeated inline mention did not yield two distinct model images.');
  const handles = referenceDescription(tool).match(/attachment:msg_[A-Za-z0-9_-]+:[1-9][0-9]*/g) ?? [];
  check(handles.length === 2 && handles[0]!.endsWith(':1') && handles[1] === handles[0]!.replace(/:1$/, ':3'),
    'Deduplicated reference_images catalog did not preserve the original message slots 1 and 3.');
  return handles;
}

function imageArguments({ operation, route }: Scenario, handles: string[]): object {
  const image = { prompt: 'synthetic image', output_path: `${operation}.png` };
  switch (operation) {
    case 'nested': return {};
    case 'batch': return { ...image, prompt: 'synthetic batch', n: 2 };
    case 'cancel': return { ...image, prompt: 'synthetic cancellation' };
    case 'inflight': return { ...image, prompt: 'synthetic inflight' };
    case 'rejected': return { ...image, prompt: 'synthetic rejection' };
    case 'svg':
    case 'gif': return {
      ...image, output_path: `${operation}.${operation}`, output_format: operation, complexity: 'low', size: 'auto',
      ...(operation === 'gif' ? { frame_count: 2, frame_duration_ms: 200 } : { svg_model: 'gpt-6-astra' }),
    };
    case 'edit': return {
      ...image, reference_images: [...handles, 'generate.png'], background: 'transparent',
      ...(route === 'api' ? { complexity: 'low' } : {}),
    };
    case 'deny': return { ...image, output_path: 'restricted/deny.png' };
    case 'deny-read': return { ...image, reference_images: ['restricted/reference.png'] };
    case 'foreign-attachment': return { ...image, reference_images: [handles[0]] };
    case 'singular-reference': return { ...image, reference_image: 'reference.png' };
    case 'null-references': return { ...image, reference_images: null };
    case 'null-count': return { ...image, n: null };
    default: return image;
  }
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

// Each run has its own scripted model, expected session modes and intercepted backend traffic.
export class SyntheticProvider {
  readonly scenarios = new Map<string, Scenario>();
  readonly events: ObjectValue[] = [];
  readonly catalogEvents: ObjectValue[] = [];
  readonly statusOverrides = new Map<string, SessionMode>();
  defaultMode: SessionMode = 'off';
  modelRequests = 0;
  backendAttempts = 0;
  pendingImage?: ServerResponse;
  private attachmentHandles: string[] = [];

  static network(mode: Route, account: string) {
    return { token: apiKey, account, attachmentPNGs, nestedTarget: toolsByRoute[mode], ...(mode === 'chatgpt' ? { oauthToken } : {}) };
  }

  constructor(host: SmokeHost) {
    host.providerServer.on('request', (request, response) => {
      void this.handle(request, response, host).catch(error => {
        host.fail(error instanceof SmokeError ? error.message : 'Synthetic provider rejected an unexpected request.');
        response.writeHead(500).end('Synthetic fixture contract failed.');
      });
    });
  }

  selected(sessionID: string): SessionMode {
    return this.statusOverrides.get(sessionID) ?? this.defaultMode;
  }

  private async handle(request: IncomingMessage, response: ServerResponse, host: SmokeHost): Promise<void> {
    if (request.method === 'GET' && request.url === '/image-release') {
      check(!this.pendingImage, 'Unexpected concurrent synthetic image wait.');
      this.pendingImage = response;
      return;
    }
    check(request.method === 'POST', 'Unexpected fixture HTTP method.');
    if (request.url?.startsWith('/v1/images/')) {
      this.backendAttempts++;
      host.fail('Native tool dispatched to the synthetic image endpoint.');
      response.writeHead(400).end('Unexpected native image request.');
      return;
    }
    const payload = await body(request);
    if (request.url === '/image-event') {
      if (payload.operation === 'backend-attempt') {
        check(++this.backendAttempts <= 10, 'Too many synthetic backend attempts.');
      } else if (payload.operation === 'catalog-reload') {
        check(this.catalogEvents.length < 100, 'Too many synthetic catalog reloads.');
        this.catalogEvents.push(payload);
      } else {
        check(this.events.length < 10, 'Too many synthetic backend events.');
        this.events.push(payload);
      }
      response.writeHead(204).end();
      return;
    }
    check(request.url === '/v1/chat/completions', 'Unexpected synthetic provider path.');
    this.complete(String(request.headers['x-fixture-session']), payload, response);
  }

  private complete(sessionID: string, payload: ObjectValue, response: ServerResponse): void {
    this.modelRequests++;
    const scenario = this.scenarios.get(sessionID);
    check(scenario, 'Unexpected synthetic model session.');
    scenario.requests.push(payload);
    check(scenario.requests.length <= 2, 'Unexpected additional synthetic model request.');
    check(!hasCredential(payload), 'A synthetic image credential reached the model request.');
    const schemas = JSON.stringify(payload.tools ?? []);
    check(!attachmentPNGs.some(data => schemas.includes(data)), 'Attachment catalog exposed base64 to tool arguments.');
    const { operation } = scenario;
    if (operation === 'foreign-attachment') check(!schemas.includes('attachment:msg_'), 'Attachment catalog leaked across sessions.');
    const callTool = (name: string, args: object) => {
      scenario.callID = `call_${randomUUID()}`;
      stream(response, {
        role: 'assistant', tool_calls: [{ index: 0, id: scenario.callID, type: 'function', function: { name, arguments: JSON.stringify(args) } }],
      }, 'tool_calls');
    };
    const first = scenario.requests.length === 1;
    if ((operation === 'code-mode' || operation === 'code-call') && first) {
      check(array(payload.tools).some(item => object(object(item).function).name === 'execute'), 'Catalog probe was not offered Code Mode.');
      const code = operation === 'code-mode'
        ? `const paths = ${JSON.stringify(imageToolNames.map(name => `tools.${name}`))}; return "image-catalog:" + paths.filter(path => search({query: path}).items.some(item => item.path === path)).join(",");`
        : `try { await tools.${toolsByRoute[scenario.route]}({prompt: "synthetic code call", output_path: "code-call.png"}); return "completed" } catch (error) { return error.message }`;
      callTool('execute', { code });
      return;
    }
    if (operation === 'probe' || operation === 'catalog-reload' || operation === 'code-mode') {
      stream(response, { role: 'assistant', content: 'Synthetic tool inventory probe completed.' }, 'stop');
      return;
    }
    const imageTools = registeredImageTools(payload);
    if (operation === 'stale-native' && first) {
      check(isDeepStrictEqual(imageTools, [nativeTool]), 'Held request did not capture the native image tool.');
      scenario.release = () => callTool(nativeTool, { prompt: 'synthetic native image', model: `${providerID}/synthetic-image`, path: 'stale-native.png' });
      return;
    }
    check(isDeepStrictEqual(imageTools, visible(this.selected(sessionID))), `Unexpected image tools for ${operation} request ${scenario.requests.length}: ${JSON.stringify(imageTools)}.`);
    if (!first) {
      stream(response, { role: 'assistant', content: 'Synthetic fixture completed.' }, 'stop');
      return;
    }
    const routeTool = operation === 'nested' ? nestedProbe : toolsByRoute[scenario.route];
    const tool = array(payload.tools).map(item => object(object(item).function)).find(item => item.name === routeTool);
    check(operation === 'forged' ? !tool : tool, 'Synthetic model did not receive the expected image schema.');
    if (operation === 'edit') this.attachmentHandles = editHandles(payload, tool!);
    const args = imageArguments(scenario, this.attachmentHandles);
    if (operation === 'stale') scenario.release = () => callTool(routeTool, args);
    else callTool(routeTool, args);
  }
}
