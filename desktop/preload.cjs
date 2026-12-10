const { contextBridge, ipcRenderer } = require("electron");
const subscribe = (channel, callback) => {
  const listener = (_event, value) => callback(value);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
};
// A command can arrive before the app has mounted its listener (a window the
// command itself opened); hold a few until someone listens.
const commandListeners = new Set();
const pendingCommands = [];
ipcRenderer.on("desktop:command", (_event, value) => {
  if (commandListeners.size) for (const listener of commandListeners) listener(value);
  else if (pendingCommands.length < 10) pendingCommands.push(value);
});
const attached = process.argv.includes("--relay-attached=true");
const popoutArg = process.argv.find((value) => value.startsWith("--relay-popout="));
contextBridge.exposeInMainWorld("relayDesktop", {
  platform: process.platform,
  capabilities: {
    launchAtLogin: process.argv.includes("--relay-login-supported=true"),
    multipleWindows: true,
    attachedServer: attached,
    sharing: attached || process.argv.includes("--relay-sharing=true"),
    localFiles: !attached,
    chooseFolders: process.argv.includes("--relay-choose-folders=true"),
    popouts: true,
  },
  // The chat route this window holds when it is a pop-out.
  popout: popoutArg ? popoutArg.slice("--relay-popout=".length) : null,
  fullscreen: false,
  onNavigate: (callback) => subscribe("desktop:navigate", callback),
  onCommand: (callback) => {
    commandListeners.add(callback);
    for (const value of pendingCommands.splice(0)) callback(value);
    return () => commandListeners.delete(callback);
  },
  onFullscreen: (callback) => subscribe("desktop:fullscreen", callback),
  chooseDirectory: () => ipcRenderer.invoke("desktop:choose-directory"),
  setBadge: (count) => ipcRenderer.invoke("desktop:badge", count),
  notify: (notification) => ipcRenderer.invoke("desktop:notify", notification),
  setTheme: (theme) => ipcRenderer.invoke("desktop:theme", theme),
  setActivity: (state) => ipcRenderer.invoke("desktop:activity", state),
  getPreferences: () => ipcRenderer.invoke("desktop:preferences"),
  setPreferences: (preferences) => ipcRenderer.invoke("desktop:set-preferences", preferences),
  getConnection: () => ipcRenderer.invoke("desktop:connection"),
  setConnection: (connection) => ipcRenderer.invoke("desktop:set-connection", connection),
  importPrivateData: () => ipcRenderer.invoke("desktop:import-private-data"),
  revealPath: (path) => ipcRenderer.invoke("desktop:reveal", path),
  openPath: (path) => ipcRenderer.invoke("desktop:open", path),
  newWindow: (path) => ipcRenderer.invoke("desktop:new-window", path),
  popOut: (path) => ipcRenderer.invoke("desktop:pop-out", path),
  returnPopout: (chatId, path) => ipcRenderer.invoke("desktop:return-popout", chatId, path),
  showInMainWindow: (path) => ipcRenderer.invoke("desktop:show", path),
  getPopouts: () => ipcRenderer.invoke("desktop:popouts"),
  onPopouts: (callback) => subscribe("desktop:popouts", callback),
});
