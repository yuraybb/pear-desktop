/**
 * The subset of `ipcRenderer` bridged into the page. Listeners receive `null`
 * instead of the Electron event, which would hand the page the whole
 * `ipcRenderer` instance through `event.sender`.
 */
export interface RendererIpc {
  // oxlint-disable-next-line typescript/no-explicit-any
  on: (
    channel: string,
    listener: (event: null, ...args: any[]) => void,
  ) => void;
  removeAllListeners: (channel: string) => void;
  send: (channel: string, ...args: unknown[]) => void;
  invoke: (channel: string, ...args: unknown[]) => Promise<unknown>;
}
