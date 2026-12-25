// Plain-Node launcher for the WorkBuddy 5.9.3 daemon (fnOS / NAS).
//
// The daemon shipped in the official Linux DEB is normally started by Electron.
// Under fnOS we run it with the system Node.js 22, so we provide the same
// `process.resourcesPath` that Electron sets for bundled-asset resolution.
//
// 5.9.3 additionally introduced the IM Channels extension (QQ / WeChat / WeCom
// agent bindings).  Its desktop bootstrap requires a native
// `workbuddy-editor-sdk-supervisor` binary that is NOT part of the Linux DEB at
// all -- the Electron main process injects a headless "unavailable" backend in
// that case.  The stdio daemon has no main process to do that, so we inject the
// very same backend here, via the documented `imChannelsBackend` option of
// runDaemonAppServerEntry().  Everything else (Agent, terminal, files, office
// docs, experts, skills, MCP, connectors, automations, local models ...) is
// untouched and runs the original 5.9.3 code.
const path = require('node:path');
const Module = require('node:module');

const appDir = process.env.WB_APP_DIR || path.resolve(__dirname, '..', 'runtime');
process.resourcesPath = process.env.WORKBUDDY_RESOURCES_PATH || appDir;

// channel-sdk's centrifuge transport uses `globalThis.WebSocket`.  On Electron
// that is Chromium's proxy-aware socket; in plain Node it is undici, which
// ignores HTTPS_PROXY and cannot be given an agent.  Install the fnOS
// proxy-aware transport BEFORE the daemon (and its extensions) are loaded.
// Diagnostics go to stderr: stdout is the stdio JSON-RPC channel.
try {
  require('./wss-proxy.cjs').install((...parts) => {
    try { process.stderr.write('[fnos-adapter] ' + parts.join(' ') + '\n'); } catch {}
  });
} catch (err) {
  try { process.stderr.write('[fnos-adapter] wss-proxy install failed: ' + err.message + '\n'); } catch {}
}

function unavailableError() {
  return Object.assign(new Error('IM Channels are not available in headless mode'), { code: 'NOT_SUPPORTED' });
}
function unavailableApi() {
  return new Proxy(() => Promise.reject(unavailableError()), {
    get: (_t, key) => (typeof key === 'symbol' || key === 'then' ? undefined : unavailableApi()),
    apply: () => Promise.reject(unavailableError()),
  });
}
function createUnavailableImChannelsBackend() {
  return {
    facade: unavailableApi(),
    reader: unavailableApi(),
    contextualHandlers: new Map(),
    searchers: [],
    disposeSearch() {},
    bindRegistry() {},
    start() {},
    captureActivation() { throw unavailableError(); },
    activationPolicy: () => undefined,
    internalServiceAccess: () => undefined,
    includeExtension: (ext) => !ext || ext.id !== 'im-channels',
    startPublicEventPublisher: () => () => {},
    startInvocationUpdatePublisher: () => () => {},
    dispose: async () => {},
  };
}

// daemon-app-server-entry.js lazily requires ./daemon-app-server-main.js and
// calls runDaemonAppServerEntry() with no arguments.  Wrap that export so the
// headless IM backend is passed in without modifying any vendor file.
const originalLoad = Module._load;
Module._load = function patchedLoad(request, parent, isMain) {
  const mod = originalLoad.apply(this, arguments);
  if (
    typeof request === 'string'
    && /daemon-app-server-main(\.js)?$/.test(request)
    && mod
    && typeof mod.runDaemonAppServerEntry === 'function'
    && !mod.__wbFnOsPatched
  ) {
    const original = mod.runDaemonAppServerEntry;
    Object.defineProperty(mod, '__wbFnOsPatched', { value: true, enumerable: false });
    mod.runDaemonAppServerEntry = (options = {}) => original({
      ...options,
      imChannelsBackend: options.imChannelsBackend || createUnavailableImChannelsBackend(),
    });
  }
  return mod;
};

require(path.join(appDir, 'main/daemon-app-server-entry.js'));
