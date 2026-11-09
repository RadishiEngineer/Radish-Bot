const fs = require('fs');
const path = require('path');
const http = require('http');
const assert = require('assert/strict');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const root = path.resolve(__dirname, '..');
const defaults = require(path.join(root, 'src/config')).DEFAULT_CONFIG;
const longName = '用于检查长名称与状态标签布局的直播间' + '很长的名称'.repeat(8);
const config = { ...defaults, aiEnabled: true, liveReportEnabled: true, guardMonitorEnabled: true,
  rooms: [{ uid: '123456789', roomId: '23456789', groupId: '123456789', name: longName, settings: {} }],
  aiRules: [{ type: 'contains', keyword: '你好', replies: ['你好，欢迎来到直播间！'] }] };
const fixture = pathname => {
  if (pathname === '/api/config') return config;
  if (pathname.endsWith('message-template')) return { ok: true, defaultTemplate: defaults.messageTemplate };
  if (pathname.endsWith('offline-template')) return { ok: true, defaultTemplate: defaults.offlineTemplate };
  if (pathname.endsWith('napcat/status')) return { ok: true };
  if (pathname.endsWith('rooms/status')) return { ok: true, rooms: [{ ...config.rooms[0], liveStatus: 1, title: '直播标题'.repeat(25) }] };
  if (pathname.endsWith('overview/live-rooms')) return { ok: true, liveRooms: [{ ...config.rooms[0], liveStatus: 1, online: 123456, title: '直播标题'.repeat(25) }] };
  if (pathname.endsWith('live-report/status')) return {
    globalEnabled: true, enabledRooms: [{ uid: '123456789' }, { uid: '987654321' }],
    recorders: [{ live: true, danmuEventCount: 1300, danmuCount: 1286, danmuMissingUidCount: 14,
      giftProfit: 268.5, giftDiagnostics: { receivedV1: 31, receivedV2: 4, counted: 24, blind: 4, silver: 7 } }]
  };
  return { ok: true, message: [{ type: 'text', data: { text: '通知预览内容\n' + '长文本'.repeat(80) } }] };
};
const server = http.createServer((req, res) => {
  const pathname = new URL(req.url, 'http://localhost').pathname.replace(/^\/admin\/robot/, '');
  if (pathname.startsWith('/api/')) {
    if (req.method !== 'GET') { res.writeHead(405); res.end('{}'); return; }
    res.setHeader('Content-Type', 'application/json'); res.end(JSON.stringify(fixture(pathname))); return;
  }
  const file = path.join(root, 'public', pathname === '/' ? 'index.html' : pathname);
  res.setHeader('Content-Type', file.endsWith('.css') ? 'text/css' : file.endsWith('.js') ? 'text/javascript' : 'text/html');
  fs.readFile(file, (err, data) => { res.statusCode = err ? 404 : 200; res.end(err ? '' : data); });
});
const baseline = process.argv.includes('--baseline');
const out = path.join(root, 'docs/webui-verification');
fs.mkdirSync(out, { recursive: true });
const measurements = [];
const reportChecks = [];
(async () => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const browser = await chromium.launch({ executablePath: process.env.WEBUI_BROWSER_PATH, headless: true });
  try {
    for (const width of [320, 375, 640, 768, 900, 1024, 1280, 1440]) {
      const page = await browser.newPage({ viewport: { width, height: width === 320 ? 568 : width === 375 ? 812 : 900 }, reducedMotion: 'reduce' });
      const errors = [];
      page.on('pageerror', e => errors.push(e.message));
      await page.goto(`http://127.0.0.1:${server.address().port}/admin/robot/`);
      await page.waitForFunction(() => document.querySelector('.status-ok'));
      await page.waitForSelector('.live-room-name');
      const measure = async view => {
        const result = await page.evaluate(() => {
          const nodes = [...document.querySelectorAll('body *')].filter(e => {
            const r = e.getBoundingClientRect();
            return r.width && r.height && getComputedStyle(e).visibility !== 'hidden';
          });
          const overflows = nodes.filter(e => e.getBoundingClientRect().right > innerWidth + 1 || e.getBoundingClientRect().left < -1)
            .map(e => ({ tag: e.tagName, class: e.className.baseVal || e.className, right: Math.round(e.getBoundingClientRect().right) })).slice(0, 12);
          return { scrollWidth: document.documentElement.scrollWidth, viewport: innerWidth, overflows };
        });
        measurements.push({ width, view, ...result });
        if (!baseline) {
          assert.ok(result.scrollWidth <= width + 1, `${width}px ${view}: page overflow`);
          assert.deepEqual(result.overflows, [], `${width}px ${view}: clipped or overflowing elements`);
        }
      };
      await measure('overview');
      if ([375, 1440].includes(width)) await page.screenshot({ path: path.join(out, `${baseline ? 'before-' : ''}overview-${width}.png`) });
      await page.click('[data-view-target="rooms"]');
      await measure('rooms');
      if ([375, 1440].includes(width)) await page.screenshot({ path: path.join(out, `rooms-${width}.png`) });
      await page.click('.room-more summary');
      await measure('room-menu');
      await page.click('.room-more summary');
      await page.evaluate(() => previewRoom(0, 'live'));
      await page.waitForSelector('#preview-section', { state: 'visible' });
      await measure('message-preview');
      await page.click('#btn-close-preview');
      await page.click('#btn-open-add-room');
      await measure('add-dialog');
      const dialogBounds = await page.locator('#add-room-modal .modal-card').boundingBox();
      assert.ok(dialogBounds.y >= 0 && dialogBounds.y + dialogBounds.height <= page.viewportSize().height + 1, 'Dialog must fit the viewport');
      await page.locator('#btn-add-room').scrollIntoViewIfNeeded();
      assert.ok(await page.locator('#btn-add-room').isVisible(), 'Dialog action must remain reachable');
      if (width === 375) await page.screenshot({ path: path.join(out, 'add-dialog-375.png') });
      await page.click('#btn-close-add-room');
      await page.click('.room-actions > button');
      await measure('room-settings');
      if ([375, 1440].includes(width)) await page.locator('.room-template-section').first().screenshot({ path: path.join(out, `room-templates-${width}.png`), style: '.sidebar, .toast { opacity: 0 !important; visibility: hidden !important; }' });
      await page.click('#btn-sync-room-settings');
      await measure('sync-dialog');
      await page.click('#btn-cancel-sync-room-settings');
      await page.click('[data-view-target="settings"]');
      await measure('templates-live');
      await page.click('[data-template-target="offline"]');
      await measure('templates-offline');
      await page.click('[data-view-target="settings"]');
      for (const tab of ['basic', 'moderation', 'runtime', 'ai-provider']) {
        await page.click(`[data-settings-tab="${tab}"]`);
        await measure('settings-' + tab);
        if (tab === 'basic' && [375, 1440].includes(width)) {
          await page.locator('.today-meal-settings-section').screenshot({ path: path.join(out, `meal-settings-${width}.png`), style: '.sidebar, .toast { opacity: 0 !important; visibility: hidden !important; }' });
          await page.locator('.settings-tab-panel[data-settings-panel="basic"]').screenshot({ path: path.join(out, `settings-${width}.png`), style: '.sidebar, .toast { opacity: 0 !important; visibility: hidden !important; }' });
        }
      }
      await page.click('[data-settings-tab="basic"]');
      const reportGrid = page.locator('#live-report-options-grid');
      assert.equal(await reportGrid.locator('[data-live-report-option]').count(), 22);
      assert.deepEqual(await reportGrid.locator('.report-option-group h3').allTextContents(), ['基础数据', '互动统计', '榜单与观众', '趋势与词云']);
      const reportBaseline = await page.evaluate(() => collectLiveReportOptions());
      assert.deepEqual(reportBaseline, defaults.liveReportOptions);
      await reportGrid.getByRole('button', { name: '全部隐藏' }).click();
      const hiddenOptions = await page.evaluate(() => collectLiveReportOptions());
      assert.ok(Object.values(hiddenOptions).every(value => value === false || value === 0));
      assert.equal(await reportGrid.locator('.report-options-summary').textContent(), '已选择 0 / 22 项');
      const personalBaseline = await page.evaluate(() => collectLiveReportOptions(document.getElementById('room-live-report-options-grid')));
      assert.deepEqual(personalBaseline, defaults.liveReportOptions, 'Global actions must not change room options');
      await reportGrid.getByRole('button', { name: '全部展示' }).click();
      assert.equal(await reportGrid.locator('.report-options-summary').textContent(), '已选择 22 / 22 项');
      await page.locator('#input-live-report-scRanking').fill('15');
      assert.equal((await page.evaluate(() => collectLiveReportOptions())).scRanking, 10, 'Rankings must remain bounded');
      await page.locator('#input-live-report-scRanking').fill('10');
      const savePayload = await page.evaluate(() => collectLiveReportOptions());
      let savedBody;
      await page.route('**/api/config', async route => {
        if (route.request().method() !== 'POST') return route.continue();
        savedBody = route.request().postDataJSON();
        await route.fulfill({ json: { ok: true, config: { ...config, ...savedBody } } });
      });
      await page.click('#btn-save-live-report');
      await page.waitForFunction(() => document.getElementById('toast').textContent === '直播报告设置已保存');
      assert.deepEqual(savedBody.liveReportOptions, savePayload, 'Save must include all grouped fields');
      assert.equal(savedBody.liveReportEnabled, true);
      assert.equal(savedBody.liveReportTemplate, defaults.liveReportTemplate);
      await page.evaluate(options => renderLiveReportOptions(options), reportBaseline);
      await measure('live-report-global');
      assert.equal(await page.locator('#live-report-recording-count').textContent(), '1');
      assert.equal(await page.locator('#live-report-danmu-count').textContent(), '1286');
      assert.equal(await page.locator('#live-report-gift-profit').textContent(), '268.50');
      if ([375, 1440].includes(width)) await page.locator('.live-report-section').screenshot({ path: path.join(out, `live-report-${width}.png`), style: '.sidebar, .toast { opacity: 0 !important; visibility: hidden !important; }' });
      await page.evaluate(() => {
        currentConfig.rooms.push({ uid: '987654321', roomId: '87654321', groupId: '987654321', name: '预览对象二', settings: {} });
        updateReportPreviewRoomSelect(currentConfig.rooms);
      });
      await page.selectOption('#preview-live-report-room', '987654321');
      const previewQueries = [];
      await page.route('**/api/live-report/preview-image?*', async route => {
        previewQueries.push(new URL(route.request().url()).searchParams);
        await new Promise(resolve => setTimeout(resolve, 150));
        await route.fulfill({ contentType: 'image/svg+xml', body: '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1600"><rect width="800" height="1600" fill="#f2f7ff"/><text x="80" y="120" font-size="40">Report preview fixture</text></svg>' });
      });
      await page.click('#btn-preview-live-report');
      assert.equal(await page.locator('#btn-preview-live-report').isDisabled(), true);
      await page.waitForSelector('.report-preview-image');
      await page.waitForFunction(() => document.querySelector('.report-preview-image').naturalHeight === 1600);
      assert.equal(previewQueries[0].get('uid'), '987654321');
      assert.equal(previewQueries[0].get('global'), '1', 'Global preview must use saved global options');
      assert.equal(await page.evaluate(() => document.body.classList.contains('modal-open')), true);
      assert.equal(await page.locator('.report-preview-image').evaluate(img => getComputedStyle(img).maxHeight), 'none');
      await measure('live-report-preview');
      await page.click('#btn-close-preview');
      assert.equal(await page.evaluate(() => liveReportPreviewUrl), null, 'Closing preview must release image URL');
      await page.click('[data-view-target="rooms"]');
      await page.locator('.room-actions > button').first().click();
      await measure('live-report-room');
      assert.equal(await page.locator('#room-live-report-options-grid [data-live-report-option]').count(), 22);
      if ([375, 1440].includes(width)) await page.locator('.room-live-report-section').screenshot({ path: path.join(out, `room-live-report-${width}.png`), style: '.sidebar, .toast { opacity: 0 !important; visibility: hidden !important; }' });
      await page.click('.report-room-actions .btn');
      await page.waitForSelector('.report-preview-image');
      assert.equal(previewQueries[1].get('uid'), '123456789');
      assert.equal(previewQueries[1].has('global'), false, 'Room preview must retain room options');
      await page.click('#btn-close-preview');
      await page.route('**/api/live-report/preview-image?*', route => route.fulfill({ status: 500, json: { error: '模拟生成失败' } }));
      await page.click('.report-room-actions .btn');
      await page.waitForFunction(() => document.getElementById('toast').textContent.includes('模拟生成失败'));
      assert.equal(await page.locator('.report-room-actions .btn').isEnabled(), true, 'Failed preview must restore its button');
      assert.equal(await page.locator('#preview-section').isVisible(), false);
      reportChecks.push({ width, groups: 4, options: 22, bulkActions: 'passed', saving: 'passed', globalPreview: 'passed', roomPreview: 'passed', previewFailure: 'passed' });
      assert.deepEqual(errors, [], `JavaScript errors at ${width}px`);
      await page.close();
    }
  } finally { await browser.close(); server.close(); }
  fs.writeFileSync(path.join(out, baseline ? 'baseline.json' : 'results.json'), JSON.stringify(measurements, null, 2));
  fs.writeFileSync(path.join(out, 'live-report-results.json'), JSON.stringify(reportChecks, null, 2));
  console.log(JSON.stringify(measurements.filter(m => m.scrollWidth > m.width + 1), null, 2));
  console.log(`${measurements.length} page/viewport checks completed.`);
})().catch(e => { console.error(e); server.close(); process.exitCode = 1; });
