// Looks inside the packaged app through its debugging port.
const { chromium } = require('playwright-core');
(async () => {
  const b = await chromium.connectOverCDP('http://127.0.0.1:9333', { timeout: 15000 });
  const page = b.contexts()[0].pages()[0];
  const s = await page.evaluate(() => window.api.call('get-state'));
  console.log(process.argv[2], 'permission:', s.permission, '| title:', await page.textContent('#title'));
  if (process.argv[3]) { await page.evaluate((c) => window.api.call(c), process.argv[3]).catch(() => {}); console.log('called', process.argv[3]); }
  if (process.argv[3] === 'list-screens') console.log('screens', (await page.evaluate(() => window.api.call('list-screens').then((l) => l.map((x) => [x.name, (x.thumbnail || '').length])))));
  process.exit(0);
})().catch((e) => { console.log(process.argv[2], 'ERR', e.message.split('\n')[0]); process.exit(0); });
