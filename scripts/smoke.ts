import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { gifFixture, svgFixture } from '../tests/fixtures/formats.ts';
import { array, check, object, pluginID, repository, SmokeError } from './smoke-host.ts';
import { apiKey, attachmentPNGs, continuation, customTools, nativeTool, nestedProbe, oauthToken, toolsByRoute, visible } from './smoke-provider.ts';
import { createSmoke, type Smoke } from './smoke-sessions.ts';

const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+ip1sAAAAASUVORK5CYII=', 'base64');

async function activatePlugin(smoke: Smoke) {
  const { host, provider, mode, waitForInventory } = smoke;
  host.stage = 'native image tool available before plugin registration';
  await waitForInventory([nativeTool]);
  host.stage = 'production plugin registration suppresses native image tool';
  const nativeSession = await smoke.createSession();
  const heldNative = await smoke.runScenario(nativeSession, 'stale-native', mode, async () => {
    await host.configure({ defaultMode: 'off', apiKey, ...(smoke.media && { defaults: { moderation: 'auto' } }) });
    await waitForInventory([], customTools);
  });
  const native = await smoke.toolState(nativeSession, nativeTool);
  check(heldNative.requests.length === 2 && native.status === 'error' && String(object(native.error).message).includes('Native image generation is disabled'),
    'The execute.before veto did not reject the captured native image call after activation.');
  check(provider.backendAttempts === 0, 'Captured native call reached an image backend.');
  await smoke.absent('stale-native.png');
  smoke.suppressionRequired = true;
  await host.checkPlugin();
}

async function configureCredentials({ host, mode, account }: Smoke) {
  if (mode === 'api') {
    host.stage = 'API-only credential isolation';
    check(array(object(await host.api('/api/credential')).data).length === 0, 'API smoke must not have saved OAuth or API credentials.');
    return;
  }
  host.stage = 'synthetic OAuth fixture';
  const credential = object(object(await host.api('/api/credential', 'POST', {
    integrationID: 'openai', label: 'Synthetic smoke only', activate: false,
    value: { type: 'oauth', methodID: 'chatgpt-browser', access: oauthToken, refresh: 'synthetic-no-refresh', expires: Date.now() + 365 * 86400_000, metadata: { accountID: account } },
  })).data);
  check(typeof credential.id === 'string', 'Synthetic credential was not created.');
  await host.api(`/api/credential/${credential.id}/activate`, 'POST');
}

async function checkSessionModes(smoke: Smoke) {
  const { host, mode, otherMode, command, inventory } = smoke;
  host.stage = 'new sessions default off and local command feedback';
  const session = await smoke.createSession({ action: 'execute', resource: '*', effect: 'allow' });
  const otherSession = await smoke.createSession();
  check(await inventory([], session) && await inventory([], otherSession), 'A new session advertised an image tool.');
  await command(session, '');
  await command(otherSession, 'status');
  host.stage = 'switch directly in both directions without reloading configuration';
  for (const next of [mode, otherMode, mode]) {
    await command(session, next);
    await smoke.codeModeInventory(session, visible(next));
  }
  await command(session, 'on', true, 'CommandExecutionError');
  await command(session, 'status');
  check(await inventory([smoke.toolName], session), 'The removed /images on action changed the mode.');
  check(await inventory([], otherSession) && await inventory([]), 'Switching modes affected a different or new session.');
  await smoke.childInventory(session, []);
  return { session, otherSession };
}

async function checkCodeModeCalls({ host, mode, otherMode, provider, runScenario, absent }: Smoke, session: string) {
  // Since 2.6.0 a direct tool can be callable by name even when search() omits it.
  for (const route of [mode, otherMode]) {
    host.stage = `Code Mode invocation of ${toolsByRoute[route]} while ${mode} is selected`;
    const scenario = await runScenario(session, 'code-call', route);
    check(provider.backendAttempts === 0, 'An image call inside execute reached the backend.');
    await absent('code-call.png');
    const { result } = continuation(scenario);
    const expected = route === mode ? 'must be called directly' : 'Unknown tool';
    check(String(result.content).includes(expected), `Expected Code Mode rejection: ${expected}.`);
  }
}

async function checkLocationReload(smoke: Smoke, session: string) {
  const { host, mode, provider } = smoke;
  host.stage = 'captured call released after a full Location reload';
  const attempts = provider.backendAttempts;
  await smoke.runScenario(session, 'stale', mode, async () => {
    await host.api('/api/location/reload', 'POST');
    provider.statusOverrides.clear();
    await host.checkPlugin();
  });
  check(provider.backendAttempts === attempts, 'An executor from a closed Location dispatched an image.');
  check((await smoke.toolState(session)).status === 'error', 'The previous Location accepted a captured image call.');
  await smoke.absent('stale.png');
  await smoke.command(session, 'status');
  check(await smoke.inventory([], session), 'Replacement Location retained the previous image mode.');
}

async function checkIdentityChange(smoke: Smoke) {
  const { host, provider } = smoke;
  for (const kind of ['oidc', 'command'] as const) {
    host.stage = `${kind} identity replaces a saved personal Codex login`;
    await host.configure({ defaultMode: 'chatgpt', apiKey }, kind);
    await host.until(async () => {
      const { methods, connections } = object(object(await host.api('/api/integration/openai')).data);
      const offered = array(methods).map(object);
      return array(connections).map(object).some(item => item.method === 'oauth')
        && (kind === 'command' ? offered.length === 0 : offered.length === 1 && offered[0]?.id === 'identity:company');
    }, 'Expected the saved OAuth connection to remain listed under the company identity.');
    await smoke.waitForInventory([toolsByRoute.chatgpt], customTools);
    provider.defaultMode = 'chatgpt';
    provider.statusOverrides.clear();
    const attempts = provider.backendAttempts;
    const session = await smoke.createSession();
    await smoke.runScenario(session, 'identity');
    check(provider.backendAttempts === attempts, 'A company identity silently used the saved Codex account.');
    const state = await smoke.toolState(session);
    check(state.status === 'error' && String(object(state.error).message).includes('/connect'), 'Expected a direct Codex login error.');
    await smoke.absent('identity.png');
  }
}

async function checkHiddenAndStaleCalls(smoke: Smoke, session: string) {
  const { host, provider, mode, otherMode, command, runScenario, toolState } = smoke;
  host.stage = 'off rejects a forged hidden call';
  await command(session, 'off');
  check(await smoke.inventory([], session), 'Disabling images retained an image schema.');
  await runScenario(session, 'forged');
  check((await toolState(session)).status === 'error', 'A forged hidden image call was not rejected.');
  check(provider.backendAttempts === 0, 'A forged hidden image call reached the backend.');
  await smoke.absent('forged.png');
  for (const replacement of ['off', otherMode] as const) {
    host.stage = `captured ${mode} call is rejected after switching to ${replacement}`;
    await command(session, mode);
    const stale = await runScenario(session, 'stale', mode, () => command(session, replacement, false));
    const state = await toolState(session);
    check(stale.requests.length === 2 && state.status === 'error' && String(object(state.error).message).includes('No image request was submitted.'), 'Captured image call did not fail at the current-mode gate.');
    check(provider.backendAttempts === 0, 'A stale image call reached an image backend.');
    await smoke.absent('stale.png');
  }
  host.stage = 'a forged call to the other registered tool cannot dispatch';
  await runScenario(session, 'forged', mode);
  check((await toolState(session)).status === 'error', 'A forged cross-mode call was not rejected.');
  check(provider.backendAttempts === 0, 'A forged cross-mode call reached an image backend.');
  await smoke.absent('forged.png');
}

async function checkNestedCalls(smoke: Smoke) {
  const { host, provider, mode, otherMode, toolName, imageModel } = smoke;
  const nested = await smoke.createSession([{ action: nestedProbe, resource: '*', effect: 'allow' }, { action: toolName, resource: imageModel }]);
  for (const [selection, expectedError] of [
    [otherMode, `${toolName} is unavailable in session image mode "${otherMode}". No image request was submitted.`],
    [mode, `Permission denied: ${toolName}`],
  ] as const) {
    host.stage = `nested registry call to ${toolName} with ${selection} selected`;
    await smoke.command(nested, selection);
    const { requests } = await smoke.runScenario(nested, 'nested');
    check(requests.length === 2, 'Nested probe did not receive a tool result.');
    const state = await smoke.toolState(nested, nestedProbe);
    check(state.status === 'error' && String(object(state.error).message).includes(expectedError), 'Nested probe did not return the expected mode gate or model permission denial.');
    check(provider.backendAttempts === 0, 'Rejected nested registry call reached an image backend.');
    await smoke.absent('nested.png');
  }
}

async function checkInvalidInputs(smoke: Smoke, session: string) {
  const { host, provider, mode } = smoke;
  await smoke.command(session, mode);
  await writeFile(join(host.workspace, 'reference.png'), png);
  for (const [operation, expectedError] of [
    ['singular-reference', 'Unknown image'],
    ['null-references', 'reference_images must contain'],
    ['null-count', 'n must be an integer'],
  ] as const) {
    if (operation === 'null-count' && mode !== 'api') continue;
    host.stage = `reject ${operation} before image dispatch`;
    const scenario = await smoke.runScenario(session, operation);
    const invalid = await smoke.toolState(session);
    check(provider.backendAttempts === 0, 'Silently repaired input reached an image backend.');
    check(scenario.requests.length === 2 && invalid.status === 'error' && String(object(invalid.error).message).includes(expectedError),
      'Invalid input did not reach the image tool validator intact.');
    await smoke.absent(`${operation}.png`);
  }
}

async function checkGenerationAndEditing(smoke: Smoke, session: string, otherSession: string) {
  const { host, provider, mode, imageModel, runScenario, toolState } = smoke;
  const { events } = provider;
  for (const operation of ['generate', 'edit'] as const) {
    host.stage = `synthetic ${operation}`;
    const scenario = await runScenario(session, operation);
    const { media } = continuation(scenario);
    const state = await toolState(session);
    check(state.status === 'completed', 'Production image tool did not complete.');
    check((await readFile(join(host.workspace, `${operation}.png`))).equals(png), 'Production output does not match the synthetic PNG.');
    const file = array(state.content).map(object).find(item => item.type === 'file');
    check(file && typeof file.uri === 'string' && file.uri.startsWith('data:image/'), 'Image attachment did not survive host normalization.');
    check(media?.role === 'user' && array(media.content).map(object).some(part => part.type === 'image_url' && object(part.image_url).url === file.uri),
      'Normalized image did not follow its tool result in the immediate next model request.');
    if (smoke.media) {
      const assets = object(await host.api(`/api/experimental/session/${session}/asset?source=tool&type=image`));
      const asset = array(assets.data).map(object).find(item => item.callID === scenario.callID);
      check(asset?.name === `${operation}.png` && asset.mime === 'image/png' && typeof asset.blobID === 'string',
        'OpenCode did not index the tool attachment as a session image backed by a blob.');
    }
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
  host.stage = 'reject another session attachment without fallback';
  await smoke.command(otherSession, mode);
  await runScenario(otherSession, 'foreign-attachment');
  const foreign = await toolState(otherSession);
  check(foreign.status === 'error' && String(object(foreign.error).message).includes('Attachment is unavailable in this session'), 'Foreign attachment did not fail at session lookup.');
  check(provider.backendAttempts === 2 && events.length === 2, 'Foreign attachment reached image backend.');
  await smoke.absent('foreign-attachment.png');
}

async function checkCancellation(smoke: Smoke) {
  const { host, provider } = smoke;
  host.stage = 'cooperative cancellation during response body read';
  const cancelled = await smoke.createSession();
  await smoke.command(cancelled, smoke.mode);
  const beforeCancellation = provider.backendAttempts;
  const cancellation = await smoke.runScenario(cancelled, 'cancel');
  await host.until(() => provider.events.some(event => event.operation === 'cancelled'), 'Cancellation did not stop the response stream.');
  const cancelledState = await smoke.toolState(cancelled);
  check(cancelledState.status === 'error' && String(object(cancelledState.error).message).includes('[cancelled; dispatch; ambiguous]'), 'Host did not persist the cooperative post-dispatch cancellation error.');
  check(cancellation.requests.length === 1 && provider.backendAttempts === beforeCancellation + 1, 'Cancellation caused an unexpected continuation or backend attempt.');
  await smoke.absent('cancel.png');
}

async function checkPermissions(smoke: Smoke) {
  const { host, provider, mode, toolName, imageModel } = smoke;
  const { workspace } = host;
  await mkdir(join(workspace, 'restricted'));
  await writeFile(join(workspace, 'restricted/reference.png'), png);
  const absolute = (resource: string) => join(workspace, resource).replaceAll('\\', '/');
  for (const [operation, action, resource, output] of [
    ['deny', 'edit', '*', 'restricted/deny.png'],
    ['deny-model', toolName, imageModel, 'deny-model.png'],
    ['deny-policy', 'edit', 'deny-policy.png', 'deny-policy.png'],
    ['deny', 'edit', 'restricted/**', 'restricted/deny.png'],
    ['deny-read', 'read', 'restricted/**', 'deny-read.png'],
    ['deny', 'edit', absolute('restricted/deny.png'), 'restricted/deny.png'],
    ['deny-read', 'read', absolute('restricted/reference.png'), 'deny-read.png'],
  ] as const) {
    host.stage = `${action} permission denial for ${resource}`;
    // The managed tool.use rule must win even when the session allows all edits.
    const denied = await smoke.createSession(operation === 'deny-policy' ? undefined : { action, resource });
    await smoke.command(denied, mode);
    const before = provider.backendAttempts;
    await smoke.runScenario(denied, operation);
    check(provider.backendAttempts === before, 'Permission denial reached the image backend.');
    const state = await smoke.toolState(denied);
    const expected = operation === 'deny-policy' ? 'Blocked by configuration policy' : `Permission denied: ${action}`;
    check(state.status === 'error' && String(object(state.error).message).includes(expected), 'Host did not store the expected permission denial.');
    await smoke.absent(output);
  }
}

async function checkRouteSwitching(smoke: Smoke, session: string) {
  const { host, provider, mode, otherMode, runScenario, command, toolState } = smoke;
  const { events } = provider;
  host.stage = 'a mode switch does not abort or reroute an already running generation';
  const beforeRunning = provider.backendAttempts;
  const running = await runScenario(session, 'inflight', mode, () => command(session, otherMode, false));
  check(running.requests.length === 2 && (await toolState(session)).status === 'completed', 'Switching modes aborted the running generation.');
  check(provider.backendAttempts === beforeRunning + 1 && events.at(-1)?.mode === mode, 'Running generation did not stay on its original route.');
  check((await readFile(join(host.workspace, 'inflight.png'))).equals(png), 'Running generation did not save its image after switching.');
  check(await smoke.inventory(visible(otherMode), session), 'Completing a running generation changed the new session mode.');

  host.stage = `same session dispatch after switching to ${otherMode}`;
  const beforeSwitch = provider.backendAttempts;
  await runScenario(session, 'switched', otherMode);
  const switched = await toolState(session, toolsByRoute[otherMode]);
  if (mode === 'chatgpt') {
    check(switched.status === 'completed' && provider.backendAttempts === beforeSwitch + 1 && events.at(-1)?.mode === 'api'
      && (await readFile(join(host.workspace, 'switched.png'))).equals(png), 'The same session did not dispatch on the newly selected API transport.');
  } else {
    check(switched.status === 'error' && String(object(switched.error).message).includes('/connect') && provider.backendAttempts === beforeSwitch,
      'ChatGPT without OAuth did not fail locally or fell back to the API key.');
    await smoke.absent('switched.png');
  }

  host.stage = `same session switches back to ${mode}; a backend rejection never falls back`;
  await command(session, mode);
  const beforeRejection = provider.backendAttempts;
  await runScenario(session, 'rejected');
  const rejected = await toolState(session);
  check(rejected.status === 'error' && String(object(rejected.error).message).includes('remote_rejected; HTTP 400')
    && provider.backendAttempts === beforeRejection + 1 && events.at(-1)?.mode === mode, 'Rejected request retried or switched image transports.');
  await smoke.absent('rejected.png');
}

async function checkApiFormats({ host, provider, runScenario, toolState }: Smoke, session: string) {
  host.stage = 'two API results from one paid request';
  const before = provider.backendAttempts;
  const { media } = continuation(await runScenario(session, 'batch'));
  const batch = await toolState(session);
  check(batch.status === 'completed' && provider.backendAttempts === before + 1, 'Expected one request for the entire batch.');
  const files = array(batch.content).map(object).filter(item => item.type === 'file');
  const images = array(media?.content).map(object).filter(item => item.type === 'image_url');
  check(files.length === 2 && images.length === 2, 'The host lost a batch attachment or its model continuation.');
  for (const [i, name] of ['batch.png', 'batch-2.png'].entries()) {
    const saved = await readFile(join(host.workspace, name));
    check(saved.equals(i === 0 ? png : Buffer.from(attachmentPNGs[1]!, 'base64')), 'Batch output bytes were reordered or changed.');
    check(files[i]?.name === name && files[i]?.uri === object(images[i]?.image_url).url, 'Batch attachment order changed.');
  }
  for (const format of ['svg', 'gif'] as const) {
    host.stage = `synthetic ${format} output`;
    await runScenario(session, format);
    check((await toolState(session)).status === 'completed', `${format} tool failed.`);
    check((await readFile(join(host.workspace, `${format}.${format}`))).equals(format === 'svg' ? svgFixture : gifFixture), `${format} saved bytes differ.`);
  }
}

async function checkConfigReloads(smoke: Smoke, session: string, otherSession: string) {
  const { host, provider, command, inventory } = smoke;
  const backendEvents = provider.events.length;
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
    host.stage = `watched configuration reload: ${label}`;
    if (registered.length > 0) {
      const override = policy === 'off' || !policy ? 'chatgpt' : 'off';
      await command(session, override);
      check(await inventory(visible(override), session), 'Existing session did not accept the pre-reload override.');
    }
    const expected = visible(policy ?? 'off');
    await host.configure(options);
    await smoke.waitForInventory(expected, nextRegistry, session);
    provider.statusOverrides.clear();
    provider.defaultMode = policy ?? 'off';
    await delay(250, undefined, { signal: host.deadline });
    check(await inventory(expected, otherSession) && await inventory(expected), 'Existing or new session did not use the reloaded default.');
    const currentPlugins = await host.plugins();
    check(currentPlugins.some(plugin => plugin.id === pluginID && object(plugin.state).status === 'active'), 'Reloaded plugin did not activate successfully; stale-generation fallback may have occurred.');
    if (!policy) {
      await command(session, 'status', true, 'CommandNotFoundError');
    } else {
      await command(session, 'status');
      if (!nextRegistry.some(name => name === toolsByRoute.api)) {
        await command(session, 'api', true, 'CommandExecutionError');
        await command(session, 'status');
        check(await inventory(expected, session), 'Unavailable API mode changed the current schema.');
      }
    }
    check(provider.events.length === backendEvents, 'Tool inventory reload probes dispatched an image request.');
    registered = nextRegistry;
  }
  host.stage = 'new and child sessions use omitted ChatGPT default despite parent off override';
  await command(session, 'off');
  check(await inventory([], session), 'Session off override did not override the ChatGPT default.');
  await smoke.childInventory(session, [toolsByRoute.chatgpt]);
  check(provider.events.length === backendEvents, 'Default-policy probes dispatched an image request.');
}

async function checkRemoval(smoke: Smoke) {
  const { host, provider, waitForInventory } = smoke;
  const { events } = provider;
  const backendEvents = events.length;
  host.stage = 'plugin removal restores native image tool';
  smoke.suppressionRequired = false;
  await host.configure();
  await waitForInventory([nativeTool]);
  check(!(await host.plugins()).some(plugin => plugin.id === pluginID), 'Removed production plugin remained registered.');
  check(events.length === backendEvents, 'Native tool availability probes dispatched an image request.');
  host.stage = 'independent native plugin disable with production plugin absent';
  await host.configure('-opencode.tool.image-generate');
  await waitForInventory([]);
  check(events.length === backendEvents, 'Independent disable probes dispatched an image request.');
  check(provider.backendAttempts === events.filter(event => event.operation === 'generate' || event.operation === 'edit').length, 'A backend attempt failed the synthetic request contract.');
  if (smoke.mode === 'api') check(array(object(await host.api('/api/credential')).data).length === 0, 'API/reload smoke unexpectedly saved credentials.');
  host.checkHealth();
}

const args = process.argv.slice(2);
const mode = args.includes('--api') ? 'api' : 'chatgpt';
const media = args.includes('--media');
const directories = args.filter(argument => argument !== '--api' && argument !== '--media');
if (directories.length > 1 || directories.some(argument => argument.startsWith('--'))) throw new Error('Usage: smoke.ts [--api] [--media] [pluginDirectory]');
const smoke = createSmoke(mode, directories[0] ? resolve(directories[0]) : repository, media);
const { host } = smoke;
try {
  await host.start();
  await activatePlugin(smoke);
  await configureCredentials(smoke);
  const { session, otherSession } = await checkSessionModes(smoke);
  await checkCodeModeCalls(smoke, session);
  await checkLocationReload(smoke, session);
  await checkHiddenAndStaleCalls(smoke, session);
  await checkNestedCalls(smoke);
  await checkInvalidInputs(smoke, session);
  await checkGenerationAndEditing(smoke, session, otherSession);
  await checkCancellation(smoke);
  await checkPermissions(smoke);
  await checkRouteSwitching(smoke, session);
  if (mode === 'api') await checkApiFormats(smoke, session);
  else await checkIdentityChange(smoke);
  await checkConfigReloads(smoke, session, otherSession);
  await checkRemoval(smoke);
} catch (error) {
  console.error(`SYNTHETIC ONLY — smoke failed during ${host.stage}.${error instanceof SmokeError ? ` ${error.message}` : ''} Synthetic backend attempts: ${smoke.provider.backendAttempts}.`);
  process.exitCode = 1;
} finally {
  await host.close();
}

if (!process.exitCode) console.log(`SYNTHETIC ONLY — OpenCode ${host.version} (${mode}${media ? ', media_blob + session_asset' : ''}): direct schemas, session isolation, SSE, Code Mode calls, stale calls across Location reload, permissions, generation/edit, attachments, cancellation and no retry passed. ${mode === 'api' ? 'API-only credentials, no fallback, batch, SVG and GIF verified.' : 'Distinct billing routes and retained Codex login under OIDC and command identities verified.'} Watched reload, invalid config, native suppression and removal passed. Owned host and temporary state cleaned up.`);
