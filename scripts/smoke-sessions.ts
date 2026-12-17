import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import { array, check, object, providerID, SmokeError, SmokeHost, type CommandError, type ObjectValue } from './smoke-host.ts';
import {
  continuation, customTools, editPrompt, hasCredential, nativeTool, referenceDescription, registeredImageTools,
  SyntheticProvider, toolsByRoute, visible, type Route, type Scenario, type SessionMode,
} from './smoke-provider.ts';

type SmokePermission = { action: string; resource: string; effect?: 'allow' | 'deny' };
export type Smoke = ReturnType<typeof createSmoke>;

export function createSmoke(mode: Route, pluginDirectory: string, media: boolean) {
  const account = `synthetic-${randomUUID()}`;
  const host = new SmokeHost({ kind: 'server', pluginDirectory, media, network: SyntheticProvider.network(mode, account) });
  const provider = new SyntheticProvider(host);
  const toolName = toolsByRoute[mode];
  const otherMode: Route = mode === 'api' ? 'chatgpt' : 'api';
  const imageModel = mode === 'api' ? 'gpt-image-2.6-sunburst' : 'gpt-image-2';
  const smoke = {
    host, provider, mode, otherMode, account, toolName, imageModel, media, suppressionRequired: false,
    absent, createSession, runScenario, toolState, command, inventory, waitForInventory, codeModeInventory, childInventory,
  };

  async function absent(path: string): Promise<void> {
    await readFile(join(host.workspace, path)).then(
      () => { throw new SmokeError(`Unexpected output: ${path}.`); },
      error => { check(error.code === 'ENOENT', `Could not verify absence of ${path}.`); },
    );
  }

  async function createSession(permission?: SmokePermission | SmokePermission[], parentID?: string): Promise<string> {
    const response = object(await host.api('/api/session', 'POST', {
      title: 'Synthetic image fixture', location: { directory: host.workspace }, model: { providerID, id: 'synthetic' },
      ...(parentID ? { parentID } : {}),
      ...(permission ? { permissions: (Array.isArray(permission) ? permission : [permission]).map(rule => ({ effect: 'deny', ...rule })) } : {}),
    }));
    const id = object(response.data).id;
    check(typeof id === 'string' && id.startsWith('ses'), 'Private host did not create a session.');
    return id;
  }

  async function context(sessionID: string): Promise<ObjectValue[]> {
    return array(object(await host.api(`/api/session/${sessionID}/context`)).data).map(object);
  }

  async function toolState(sessionID: string, expected: string = toolName): Promise<ObjectValue> {
    const messages = await context(sessionID);
    const tools = messages.filter(message => message.type === 'assistant').flatMap(message => array(message.content)).map(object);
    const tool = tools.findLast(part => part.type === 'tool');
    check(tool?.name === expected && tool.id === provider.scenarios.get(sessionID)?.callID, `Latest tool invocation was not the current ${expected} call.`);
    check(!hasCredential(tool), 'Stored tool invocation exposed a synthetic credential.');
    return object(tool.state);
  }

  async function runScenario(sessionID: string, operation: Scenario['operation'], route: Route = mode, whileHeld?: () => Promise<void>): Promise<Scenario> {
    const scenario: Scenario = { operation, route, requests: [] };
    provider.scenarios.set(sessionID, scenario);
    const before = provider.events.length;
    await host.api(`/api/session/${sessionID}/prompt`, 'POST', operation === 'edit' ? editPrompt() : { text: `Synthetic ${operation} fixture.` });
    if (operation === 'stale' || operation === 'stale-native') {
      check(whileHeld, 'Stale scenario must change the active tools.');
      await host.until(() => Boolean(scenario.release), 'Synthetic stale request did not capture the enabled tool schema.');
      await whileHeld();
      scenario.release!();
    }
    if (operation === 'inflight') {
      check(whileHeld, 'Running scenario must change the active tools.');
      await host.until(() => Boolean(provider.pendingImage), 'Synthetic generation did not start its held response.');
      await whileHeld();
      provider.pendingImage!.writeHead(204).end();
      provider.pendingImage = undefined;
    }
    if (operation === 'cancel') {
      await host.until(() => provider.events.slice(before).some(event => event.operation === 'awaiting-cancel'), 'Synthetic cancellation did not reach the image body.');
      await host.api(`/api/session/${sessionID}/interrupt`, 'POST', { resume: false });
    }
    await host.api(`/api/experimental/session/${sessionID}/wait`, 'POST');
    host.checkHealth();
    return scenario;
  }

  async function command(sessionID: string, text: SessionMode | 'status' | 'on' | '', idle = true, expectedError?: CommandError): Promise<void> {
    const before = provider.modelRequests;
    const attempts = provider.backendAttempts;
    const statusBefore = host.statuses.length;
    const history = idle ? JSON.stringify(await context(sessionID)) : '';
    const inbox = idle ? JSON.stringify(await host.api(`/api/session/${sessionID}/inbox`)) : '';
    const response = await host.api(`/api/session/${sessionID}/command`, 'POST', { name: 'images', text }, expectedError);
    check(!hasCredential(response), 'Images command exposed a synthetic credential.');
    if (!expectedError) {
      await host.until(() => host.statuses.length > statusBefore, 'Images command did not emit a public status event.');
      if (text === 'chatgpt' || text === 'api' || text === 'off') provider.statusOverrides.set(sessionID, text);
      host.checkStatus(statusBefore, { sessionID, mode: provider.selected(sessionID), defaultMode: provider.defaultMode });
    }
    await delay(100, undefined, { signal: host.deadline });
    host.checkHealth();
    check(host.statuses.length === statusBefore + (expectedError ? 0 : 1), 'Unexpected number of image status events.');
    check(provider.modelRequests === before && provider.backendAttempts === attempts, 'Images command triggered a provider request.');
    if (idle) {
      check(JSON.stringify(await context(sessionID)) === history, 'Images command modified the session history.');
      check(JSON.stringify(await host.api(`/api/session/${sessionID}/inbox`)) === inbox, 'Images command queued a model-visible message.');
    }
  }

  // The model sees only the selected schema. An explicit catalog reload also reports all registered tools.
  async function inventory(expected: readonly string[], sessionID?: string, registered?: readonly string[]): Promise<boolean> {
    const before = provider.catalogEvents.length;
    const probe = await runScenario(sessionID ?? await createSession(), registered ? 'catalog-reload' : 'probe');
    check(probe.requests.length === 1, 'Tool inventory probe made unexpected model requests.');
    const request = probe.requests[0]!;
    const advertised = registeredImageTools(request);
    if (smoke.suppressionRequired) check(!advertised.includes(nativeTool), 'Native image tool returned while the production plugin was configured.');
    const matches = isDeepStrictEqual(advertised, [...expected].sort());
    if (matches) {
      for (const name of customTools.filter(name => expected.includes(name))) {
        const tool = array(request.tools).map(item => object(object(item).function)).find(tool => tool.name === name);
        check(tool, 'Enabled image tool lost its schema.');
        referenceDescription(tool);
      }
    }
    if (!registered) return matches;
    check(provider.catalogEvents.length === before + 1, 'Catalog reload fixture did not run exactly once.');
    const catalog = provider.catalogEvents.at(-1);
    check(catalog?.imageModelAvailable === true, 'Native image model was not available after catalog reload.');
    return matches && isDeepStrictEqual(catalog.tools, [...registered].sort()) && catalog.customToolsDirect === true;
  }

  async function waitForInventory(expected: readonly string[], registered: readonly string[] = expected, sessionID?: string): Promise<void> {
    let probes = 0;
    await host.until(async () => {
      check(++probes <= 30, 'Watched config reload exceeded the bounded probe count.');
      return await inventory(expected, sessionID) && await inventory(expected, sessionID, registered);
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
    provider.scenarios.set(parentID, report);
    check(await inventory(expected, child), 'Child session did not use the configured default mode.');
    await host.until(() => report.requests.length > 0, 'Child completion did not wake the parent.');
    await host.api(`/api/experimental/session/${parentID}/wait`, 'POST');
    const messages = JSON.stringify(report.requests[0]?.messages);
    check(report.requests.length === 1 && messages.includes(child) && messages.includes('Synthetic tool inventory probe completed.'), 'Unexpected parent turn after child inventory probe.');
    check(isDeepStrictEqual(registeredImageTools(report.requests[0]!), visible(provider.selected(parentID))), 'Child changed the parent session mode.');
  }

  return smoke;
}
