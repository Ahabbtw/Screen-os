'use strict';
// Runs inside one network namespace and drives one copy of the app.
// Reads one JSON command per line on stdin and answers on stdout.
const path = require('path');
const readline = require('readline');
const { _electron } = require(process.env.PLAYWRIGHT || 'playwright');

const [role, userData] = process.argv.slice(2);
const root = path.join(__dirname, '../..');
const reply = (data) => process.stdout.write(JSON.stringify(data) + '\n');

(async () => {
  const app = await _electron.launch({
    executablePath: process.env.SCREEN_OS_APP || path.join(root, 'node_modules/electron/dist/electron'),
    args: [...(process.env.SCREEN_OS_APP ? [] : [root]), '--no-sandbox', `--role=${role}`, `--user-data-dir=${userData}`,
      ...(role === 'view' ? ['--use-fake-device-for-media-stream'] : []), ...(process.env.EXTRA_ARGS || '').split(' ').filter(Boolean)],
    env: { ...process.env, SCREEN_OS_LOG: '1' },
  });
  app.process().stdout.on('data', (d) => process.stderr.write(`[${role}] ${d}`));
  app.process().stderr.on('data', (d) => { if (process.env.VERBOSE) process.stderr.write(`[${role}!] ${d}`); });
  const page = await app.firstWindow();
  page.on('console', (m) => process.stderr.write(`[${role} console] ${m.text()}\n`));
  page.on('pageerror', (e) => process.stderr.write(`[${role} pageerror] ${e.stack}\n`));
  await page.waitForFunction(() => document.getElementById('title').textContent !== '');
  reply({ ready: true });

  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, op, arg } = JSON.parse(line);
    try {
      let value;
      if (op === 'eval') value = await page.evaluate(arg);
      else if (op === 'click') await page.click(arg, { timeout: 5000 });
      else if (op === 'move') { await page.mouse.move(200, 200); await page.mouse.move(210, 220); }
      else if (op === 'fill') await page.fill(arg[0], arg[1]);
      else if (op === 'shot') await page.screenshot({ path: arg });
      else if (op === 'quit') { await app.close(); reply({ id }); process.exit(0); }
      reply({ id, value });
    } catch (err) {
      reply({ id, error: err.message });
    }
  }
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
