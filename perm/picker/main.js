const { app, BrowserWindow, session, systemPreferences } = require('electron');
app.whenReady().then(async () => {
  session.defaultSession.setDisplayMediaRequestHandler((r, cb) => { console.log('handler called'); cb(null); }, { useSystemPicker: true });
  const w = new BrowserWindow({ width: 500, height: 300 });
  await w.loadURL('http://localhost:8123/plain');
  w.setTitle('status ' + systemPreferences.getMediaAccessStatus('screen'));
});
