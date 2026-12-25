'use strict';
const { contextBridge, ipcRenderer } = require('electron');

const calls = [
  'get-state', 'set-settings', 'recheck', 'signal', 'note', 'fullscreen', 'keep-awake', 'copy-report', 'copy-address',
  'list-screens', 'pick-screen', 'accept', 'decline', 'stop', 'failed', 'restart-video', 'want-sound', 'frame', 'ask-permission', 'relaunch',
  'leave', 'retry', 'retry-basic', 'pause', 'connect-to',
];
const events = ['state', 'signal', 'basic', 'stop-sending', 'fullscreen'];

contextBridge.exposeInMainWorld('api', {
  call: (name, ...args) => (calls.includes(name) ? ipcRenderer.invoke(name, ...args) : Promise.reject(new Error(`Unknown call: ${name}`))),
  on: (name, fn) => { if (events.includes(name)) ipcRenderer.on(name, (event, data) => fn(data)); },
});
