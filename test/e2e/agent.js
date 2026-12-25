'use strict';
// Runs inside one network namespace and drives one copy of the app, or a plain browser.
// Reads one JSON command per line on stdin and answers on stdout.
const path = require('path');
const readline = require('readline');
const { _electron, chromium } = require(process.env.PLAYWRIGHT || 'playwright-core');

const [role, userData, address] = process.argv.slice(2);
const root = path.join(__dirname, '../..');
const reply = (data) => process.stdout.write(JSON.stringify(data) + '\n');

async function openBrowser() {
  const context = await chromium.launchPersistentContext(userData, { args: ['--no-sandbox'] });
  return { page: context.pages()[0] || await context.newPage(), close: () => context.close() };
}

async function openApp() {
  const app = await _electron.launch({
    executablePath: process.env.SCREEN_OS_APP || path.join(root, 'node_modules/electron/dist/electron'),
    args: [...(process.env.SCREEN_OS_APP ? [] : [root]), '--no-sandbox', `--role=${role}`, `--user-data-dir=${userData}`,
      ...(role === 'view' ? ['--use-fake-device-for-media-stream'] : []), ...(process.env.EXTRA_ARGS || '').split(' ').filter(Boolean)],
    env: { ...process.env, SCREEN_OS_LOG: '1' },
  });
  app.process().stdout.on('data', (d) => process.stderr.write(`[${role}] ${d}`));
  app.process().stderr.on('data', (d) => { if (process.env.VERBOSE) process.stderr.write(`[${role}!] ${d}`); });
  return { page: await app.firstWindow(), close: () => app.close() };
}

(async () => {
  const { page, close } = await (role === 'browser' ? openBrowser() : openApp());
  page.on('console', (m) => process.stderr.write(`[${role} console] ${m.text()}\n`));
  page.on('pageerror', (e) => process.stderr.write(`[${role} pageerror] ${e.stack}\n`));
  if (role === 'browser') await page.goto(address);
  await page.waitForFunction(() => document.getElementById('title').textContent !== '');
  reply({ ready: true });

  for await (const line of readline.createInterface({ input: process.stdin })) {
    const { id, op, arg } = JSON.parse(line);
    try {
      let value;
      if (op === 'eval') value = await page.evaluate(arg);
      else if (op === 'reload') await page.reload();
      else if (op === 'slow-replies') { // replies to the page's messages arrive late, as on busy Wi-Fi
        await page.route('**/send?*', async (route) => {
          const response = await route.fetch();
          await new Promise((r) => setTimeout(r, 1000));
          await route.fulfill({ response });
        });
      }
      else if (op === 'click') await page.click(arg, { timeout: 5000 });
      else if (op === 'move') { await page.mouse.move(200, 200); await page.mouse.move(210, 220); }
      else if (op === 'fill') await page.fill(arg[0], arg[1]);
      else if (op === 'pixel') { // the colour just inside the picture's left edge, half way down
        const png = (await page.screenshot({ clip: await page.evaluate(() => {
          const i = document.getElementById('pictures');
          const scale = Math.min(innerWidth / i.naturalWidth, innerHeight / i.naturalHeight);
          return { x: Math.round((innerWidth - i.naturalWidth * scale) / 2) + 8, y: Math.round(innerHeight / 2), width: 1, height: 1 };
        }) })).toString('base64');
        value = await page.evaluate(async (data) => {
          const image = Object.assign(new Image(), { src: `data:image/png;base64,${data}` });
          await image.decode();
          const canvas = Object.assign(document.createElement('canvas'), { width: 1, height: 1 });
          const context = canvas.getContext('2d');
          context.drawImage(image, 0, 0);
          return [...context.getImageData(0, 0, 1, 1).data].slice(0, 3);
        }, png);
      }
      else if (op === 'shot') await page.screenshot({ path: arg });
      else if (op === 'quit') { await close(); reply({ id }); process.exit(0); }
      reply({ id, value });
    } catch (err) {
      reply({ id, error: err.message });
    }
  }
})().catch((err) => { process.stderr.write(`${err.stack}\n`); process.exit(1); });
