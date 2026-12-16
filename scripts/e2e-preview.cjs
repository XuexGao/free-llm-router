#!/usr/bin/env node
'use strict';
const fs = require('node:fs');
const path = require('node:path');
const { chromium } = require('playwright');
const base = (process.env.PREVIEW_URL || '').trim().replace(/\/$/, '');
const outDir = path.resolve('artifacts/preview-e2e');
fs.mkdirSync(outDir, { recursive: true });
function assert(condition, message) { if (!condition) throw new Error(message); }
function escapeHtml(value) {
  return String(value).replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[ch]);
}
(async () => {
  const parsed = new URL(base);
  assert(parsed.protocol === 'https:', 'Preview must use HTTPS.');
  assert(parsed.hostname.endsWith('.preview.xiegao.top'), 'Refusing to test anything outside the dedicated Preview custom domain.');
  assert(parsed.hostname !== 'api.xiegao.top', 'Production host is forbidden.');
  const results = [];
  const pageErrors = [];
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 1000 } });
    page.on('pageerror', error => pageErrors.push(error.message));
    let health;
    let lastHealthError = '';
    const readyDeadline = Date.now() + 5 * 60 * 1000;
    while (Date.now() < readyDeadline) {
      try {
        health = await page.request.get(new URL('/healthz', base).toString(), { timeout: 10000 });
        if (health.status() === 200) break;
        const body = (await health.text()).slice(0, 1200);
        lastHealthError = 'HTTP ' + health.status() + ': ' + body;
        // PR8：5xx 多为冷启动/部署传播中，重试至 deadline，不立即判失败
      } catch (error) { lastHealthError = error.message; }
      await new Promise(resolve => setTimeout(resolve, 10000));
    }
    assert(health && health.status() === 200, 'Preview did not become ready: ' + lastHealthError);
    const healthJson = await health.json();
    assert(healthJson && healthJson.ok === true, '/healthz did not return { ok: true }.');
    const expectedSha = (process.env.EXPECTED_SHA || '').trim();
    if (expectedSha && healthJson.version && healthJson.version !== 'dev') {
      assert(healthJson.version === expectedSha, '/healthz version ' + healthJson.version + ' != expected ' + expectedSha);
      results.push({ name: 'Preview version matches SHA', detail: 'BUILD_SHA=' + expectedSha });
    }
    results.push({ name: 'Preview health endpoint', detail: 'GET /healthz returned 200 and { ok: true }' });
    const unauth = await page.request.get(new URL('/v1/models', base).toString());
    assert(unauth.status() === 401 || unauth.status() === 403, 'Unauthenticated /v1/models returned HTTP ' + unauth.status());
    results.push({ name: 'Unauthenticated /v1/models rejected', detail: 'HTTP ' + unauth.status() });
    const testKey = (process.env.PREVIEW_TEST_KEY || '').trim();
    if (testKey) {
      const auth = { authorization: 'Bearer ' + testKey };
      const models = await page.request.get(new URL('/v1/models', base).toString(), { headers: auth });
      assert(models.status() === 200, 'Authenticated /v1/models returned HTTP ' + models.status());
      results.push({ name: 'Authenticated /v1/models', detail: 'HTTP 200 with preview test key' });
      const created = await page.request.post(new URL('/chat/api/conversations', base).toString(), {
        headers: { ...auth, 'content-type': 'application/json' },
        data: { title: 'preview-e2e-probe' },
      });
      assert(created.status() === 200 || created.status() === 201, 'Create conversation HTTP ' + created.status());
      const conv = (await created.json()).conversation;
      assert(conv && conv.id, 'Conversation id missing');
      const listed = await page.request.get(new URL('/chat/api/conversations', base).toString(), { headers: auth });
      assert(listed.status() === 200, 'List conversations HTTP ' + listed.status());
      const removed = await page.request.delete(new URL('/chat/api/conversations/' + conv.id, base).toString(), { headers: auth });
      assert(removed.status() === 200, 'Delete conversation HTTP ' + removed.status());
      results.push({ name: 'Chat DO write/read/delete', detail: 'Conversation round-trip via ChatStoreDO' });
    } else {
      results.push({ name: 'Authenticated checks skipped', detail: 'PREVIEW_TEST_KEY not configured; only unauthenticated checks ran' });
    }
    const panel = await page.request.get(new URL('/panel/', base).toString());
    assert(panel.status() === 200, '/panel/ returned HTTP ' + panel.status());
    results.push({ name: 'Management panel route', detail: 'GET /panel/ returned 200' });
    const response = await page.goto(new URL('/chat/', base).toString(), { waitUntil: 'domcontentloaded', timeout: 30000 });
    assert(response && response.status() === 200, '/chat/ did not return HTTP 200');
    assert((await page.title()).includes('free-llm-router'), 'Chat page title is unexpected.');
    await page.locator('#gate').waitFor({ state: 'visible', timeout: 15000 });
    assert(await page.getByRole('heading', { name: '连接你的模型' }).isVisible(), 'API key onboarding heading is missing.');
    const keyInput = page.locator('#gate-key');
    assert(await keyInput.isVisible(), 'API key input is missing.');
    await keyInput.fill('sk-preview-smoke-test-not-a-real-key');
    assert(await keyInput.inputValue() === 'sk-preview-smoke-test-not-a-real-key', 'API key input interaction failed.');
    assert(await keyInput.getAttribute('type') === 'password', 'API key input must remain masked.');
    await keyInput.fill('');
    await page.screenshot({ path: path.join(outDir, 'chat-desktop.png'), fullPage: true });
    results.push({ name: 'Chat onboarding interaction', detail: 'Key field accepts input and remains password-masked.' });
    await page.setViewportSize({ width: 390, height: 844 });
    await page.reload({ waitUntil: 'domcontentloaded', timeout: 30000 });
    await page.locator('#gate').waitFor({ state: 'visible', timeout: 15000 });
    const dimensions = await page.evaluate(() => ({
      viewport: document.documentElement.clientWidth,
      content: document.documentElement.scrollWidth
    }));
    assert(dimensions.content <= dimensions.viewport + 1, 'Mobile horizontal overflow: ' + dimensions.content + ' > ' + dimensions.viewport);
    await page.screenshot({ path: path.join(outDir, 'chat-mobile.png'), fullPage: true });
    results.push({ name: 'Mobile responsive layout', detail: '390px viewport; no horizontal overflow.' });
    assert(pageErrors.length === 0, 'Browser page errors: ' + pageErrors.join('; '));
    results.push({ name: 'Browser runtime errors', detail: 'No uncaught page errors.' });
  } finally { await browser.close(); }
  const report = {
    generatedAt: new Date().toISOString(),
    previewUrl: base,
    scope: 'Preview-only checks; optional preview test subkey only, never production credentials.',
    results
  };
  fs.writeFileSync(path.join(outDir, 'report.json'), JSON.stringify(report, null, 2));
  const rows = results.map(r => '<tr><td>' + escapeHtml(r.name) + '</td><td>' + escapeHtml(r.detail) + '</td><td>PASS</td></tr>').join('');
  const html = '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><title>Preview E2E Report</title>' +
    '<style>body{font:16px system-ui;max-width:960px;margin:40px auto;padding:0 20px;color:#222}table{width:100%;border-collapse:collapse}td,th{padding:12px;border:1px solid #ddd;text-align:left}code{overflow-wrap:anywhere}</style>' +
    '<h1>Cloudflare Preview E2E</h1><p>Preview: <code>' + escapeHtml(base) + '</code></p><p>Generated: ' +
    escapeHtml(report.generatedAt) + '</p><p>Scope: ' + escapeHtml(report.scope) + '</p><table><thead><tr><th>Check</th><th>Details</th><th>Result</th></tr></thead><tbody>' +
    rows + '</tbody></table><p>Desktop and mobile screenshots are included in this artifact.</p></html>';
  fs.writeFileSync(path.join(outDir, 'index.html'), html);
  process.stdout.write('Preview E2E passed: ' + results.length + ' checks.\n');
})().catch(error => {
  fs.writeFileSync(path.join(outDir, 'failure.txt'), error.stack || String(error));
  process.stderr.write((error.stack || String(error)) + '\n');
  process.exitCode = 1;
});
