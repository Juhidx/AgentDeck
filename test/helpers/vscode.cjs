const Module = require('node:module');
const { dirname, sep } = require('node:path');

class EventEmitter {
  listeners = new Set();
  event = listener => {
    this.listeners.add(listener);
    return { dispose: () => this.listeners.delete(listener) };
  };

  fire(value) {
    for (const listener of this.listeners) listener(value);
  }

  dispose() {
    this.listeners.clear();
  }
}

function loadExtensionModule(t, moduleName, vscode = {}) {
  const entry = require.resolve(`../../dist/extension/${moduleName}.js`);
  const extension = dirname(require.resolve('../../dist/extension/extension.js')) + sep;
  const cached = new Map(Object.entries(require.cache).filter(([path]) => path.startsWith(extension)));
  for (const path of cached.keys()) delete require.cache[path];
  const load = Module._load;
  const shim = t.mock.method(Module, '_load', function (request, ...args) {
    if (request === 'vscode') return { EventEmitter, Uri: { joinPath: (...parts) => parts.join('/') }, ...vscode };
    return load.call(this, request, ...args);
  });
  try {
    return require(entry);
  } finally {
    shim.mock.restore();
    for (const path of Object.keys(require.cache)) {
      if (path.startsWith(extension)) delete require.cache[path];
    }
    for (const [path, module] of cached) require.cache[path] = module;
  }
}

function webviewFixture() {
  const requests = new EventEmitter();
  const visibility = new EventEmitter();
  const disposal = new EventEmitter();
  const messages = [];
  return {
    view: {
      visible: false,
      webview: {
        cspSource: 'https://fixture.invalid',
        asWebviewUri: uri => uri,
        onDidReceiveMessage: requests.event,
        postMessage: message => { messages.push(message); return Promise.resolve(true); },
      },
      onDidChangeVisibility: visibility.event,
      onDidDispose: disposal.event,
    },
    messages,
    receive: request => requests.fire(request),
    dispose: () => disposal.fire(),
  };
}

module.exports = { EventEmitter, loadExtensionModule, webviewFixture };
