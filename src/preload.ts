import { contextBridge, ipcRenderer, webFrame } from 'electron';
import is from 'electron-is';

import { loadI18n, setLanguage } from '@/i18n';

import * as config from './config';
import { redactPluginConfig } from './config/redact';
import {
  forceLoadPreloadPlugin,
  forceUnloadPreloadPlugin,
  loadAllPreloadPlugins,
} from './loader/preload';

import type { RendererIpc } from '@/types/renderer-ipc';
// @ts-expect-error dummy
globalThis.customElements = { define() {} };

new MutationObserver((mutations, observer) => {
  for (const mutation of mutations) {
    for (const node of mutation.addedNodes) {
      const elem = node as HTMLElement;
      if (elem.tagName !== 'SCRIPT') continue;

      const script = elem as HTMLScriptElement;
      if (
        !script.getAttribute('src')?.endsWith('custom-elements-es5-adapter.js')
      )
        continue;

      script.remove();

      observer.disconnect();
      return;
    }
  }
}).observe(document, { subtree: true, childList: true });

loadI18n().then(async () => {
  await setLanguage(config.get('options.language') ?? 'en');
  await loadAllPreloadPlugins();
});

ipcRenderer.on('plugin:unload', async (_, id: string) => {
  await forceUnloadPreloadPlugin(id);
});
ipcRenderer.on('plugin:enable', async (_, id: string) => {
  await forceLoadPreloadPlugin(id);
});

// Only app options and plugin switches are exposed to the page. Secrets and
// connection settings stay in the main process.
contextBridge.exposeInMainWorld('mainConfig', {
  get: (key: string) =>
    key === 'options' || key.startsWith('options.')
      ? config.get(key as Parameters<typeof config.get>[0])
      : undefined,
  plugins: {
    getPlugins: () =>
      Object.fromEntries(
        Object.entries(config.plugins.getPlugins()).map(([id, value]) => [
          id,
          redactPluginConfig(id, value),
        ]),
      ),
    isEnabled: (plugin: string) => config.plugins.isEnabled(plugin),
    setOptions: (plugin: string, options: object, exclude?: string[]) =>
      config.plugins.setOptions(
        plugin,
        redactPluginConfig(plugin, options),
        exclude,
      ),
  },
});
contextBridge.exposeInMainWorld('electronIs', is);

// Exposing `ipcRenderer` itself would also expose the raw event (and thus
// `ipcRenderer` again) plus synchronous channels. Only what the app uses is
// bridged, and listeners get `null` in place of the event.
const rendererIpc: RendererIpc = {
  on: (channel, listener) => {
    ipcRenderer.on(channel, (_event, ...args: unknown[]) => {
      listener(null, ...args);
    });
  },
  removeAllListeners: (channel) => {
    ipcRenderer.removeAllListeners(channel);
  },
  send: (channel, ...args) => {
    ipcRenderer.send(channel, ...args);
  },
  invoke: async (channel, ...args): Promise<unknown> =>
    ipcRenderer.invoke(channel, ...args),
};
contextBridge.exposeInMainWorld('ipcRenderer', rendererIpc);
contextBridge.exposeInMainWorld('reload', () =>
  ipcRenderer.send('peard:reload'),
);
contextBridge.exposeInMainWorld(
  'ELECTRON_RENDERER_URL',
  process.env.ELECTRON_RENDERER_URL,
);

const [path, script] = ipcRenderer.sendSync('get-renderer-script') as [
  string | null,
  string,
];
let blocked = true;
if (path) {
  webFrame.executeJavaScriptInIsolatedWorld(
    0,
    [
      {
        code: script,
        url: path,
      },
    ],
    true,
    () => (blocked = false),
  );
} else {
  webFrame.executeJavaScript(script, true, () => (blocked = false));
}

// HACK: Wait for the script to be executed
while (blocked);
