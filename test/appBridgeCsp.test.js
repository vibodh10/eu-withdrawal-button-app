import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { SignJWT } from 'jose';

const serverSource = fs.readFileSync(new URL('../src/server.js', import.meta.url), 'utf8');
const indexSource = fs.readFileSync(new URL('../web/index.html', import.meta.url), 'utf8');
const settingsSource = fs.readFileSync(new URL('../web/src/pages/SettingsPage.jsx', import.meta.url), 'utf8');

test('CSP allows the Shopify App Bridge CDN required by save bar UI', () => {
  assert.match(serverSource, /scriptSrc:\s*\[[\s\S]*?["']https:\/\/cdn\.shopify\.com["']/);
  assert.match(serverSource, /connectSrc:\s*\[[\s\S]*?["']https:\/\/cdn\.shopify\.com["']/);
});

test('Shopify App Bridge CDN script remains present', () => {
  assert.match(indexSource, /https:\/\/cdn\.shopify\.com\/shopifycloud\/app-bridge\.js/);
});

test('Settings keeps automatic Shopify save bar integration', () => {
  assert.match(settingsSource, /<form[\s\S]*?data-save-bar[\s\S]*?onSubmit=\{handleFormSubmit\}[\s\S]*?onReset=\{handleFormReset\}/);
  assert.match(settingsSource, /dirtyBridgeRef/);
  assert.match(settingsSource, /input\.dispatchEvent\(\s*new Event\(["']input["'], \{ bubbles: true \}\)\s*\)/);
});

// Boot the real Express stack on loopback with a synthetic app and no remote calls.
// Return only header values, never any of the incoming URL or authorization data.
async function inspectHeaders(serverUrl, shopifyUrl) {
  const { Server } = await import('node:http');
  const { once } = await import('node:events');
  const { readFileSync } = await import('node:fs');
  const cases = JSON.parse(readFileSync(0, 'utf8'));
  const listen = Server.prototype.listen;
  const localFetch = globalThis.fetch;
  let server;
  Server.prototype.listen = function (_port, ready) {
    server = this;
    return listen.call(this, 0, '127.0.0.1', ready);
  };
  globalThis.fetch = async () => { throw new Error('External requests disabled'); };
  await import(serverUrl);
  const { shopify } = await import(shopifyUrl);
  shopify.auth.begin = ({ rawResponse }) => rawResponse.redirect('/test-install');
  shopify.auth.callback = async () => { throw new Error('test callback error'); };
  if (!server.listening) await once(server, 'listening');
  try {
    for (const { path, method, headers } of cases) {
      const result = await localFetch('http://127.0.0.1:' + server.address().port + path, {
        redirect: 'manual', method, headers,
      });
      const get = name => result.headers.get(name);
      process.stdout.write('check ' + JSON.stringify({
        status: result.status, csp: get('content-security-policy'), cache: get('cache-control'),
        frame: get('x-frame-options'), referrer: get('referrer-policy'),
      }) + '\n');
      await result.body?.cancel();
    }
  } finally {
    server.close();
  }
}

test('real document and OAuth responses restrict framing to verified shops and Shopify Admin', async t => {
  const cwd = fs.mkdtempSync(join(tmpdir(), 'app-csp-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const secret = 'synthetic-csp-secret';
  const key = 'test-app';
  const first = 'merchant-one.myshopify.com';
  const second = 'merchant-two.myshopify.com';
  const admin = 'https://admin.shopify.com';
  const now = Math.floor(Date.now() / 1000);
  const launch = (shop, timestamp = now) => {
    const params = new URLSearchParams({ embedded: '1', host: 'YWRtaW4', shop, timestamp });
    const hmac = createHmac('sha256', secret).update(params.toString()).digest('hex');
    params.append('hmac', hmac);
    return params.toString();
  };
  const token = (shop, extra = {}, signingKey = secret) => new SignJWT({
    iss: 'https://' + shop + '/admin', dest: 'https://' + shop, aud: key, nbf: now - 10,
    exp: now + 120, ...extra,
  }).setProtectedHeader({ alg: 'HS256' }).sign(new TextEncoder().encode(signingKey));
  const valid = await token(first);
  const cases = [
    { path: '/?' + launch(first), shop: first },
    { path: '/?' + launch(second), shop: second, method: 'HEAD' },
    { path: '/?id_token=' + valid, shop: first },
    { path: '/?shop=' + first + '&billing_return=1&id_token=' + valid, shop: first },
    { path: '/?billing_return=1&shop=' + first },
    { path: '/?shop=' + first + '&host=YWRtaW4', headers: { Referer: 'https://' + first, 'X-Forwarded-Host': first } },
    { path: '/?' + launch(first).replace(first, second) },
    { path: '/?' + launch(first, now - 3600) },
    { path: '/?' + launch(first) + '&shop=' + second },
    { path: '/?' + launch(first + '.invalid') },
    { path: '/?' + launch(first + '; frame-ancestors *') },
    { path: '/?shop=' + second + '&id_token=' + valid },
    { path: '/?id_token=' + valid + '&id_token=' + valid },
    { path: '/?id_token=invalid' },
    { path: '/?id_token=' + await token(first, {}, 'other-test-key') },
    { path: '/?id_token=' + await token(first, { aud: 'other-app' }) },
    { path: '/?id_token=' + await token(first, { exp: now - 1 }) },
    { path: '/?id_token=' + await token(first, { nbf: now + 3600 }) },
    { path: '/?id_token=' + await token(first, { iss: 'https://' + first + '/other' }) },
    { path: '/?id_token=' + await token(first, { dest: 'https://' + first + '/other' }) },
    { path: '/?id_token=' + await token(first, { dest: 'https://' + second }) },
    { path: '/auth?shop=' + first, status: 302 },
    { path: '/auth/callback?' + launch(first), shop: first, status: 500 },
    { path: '/admin/me?' + launch(first), status: 401, shop: first },
    { path: '/billing/status?shop=' + first, status: 401 },
    { path: '/', headers: { Authorization: 'Bearer ' + valid }, shop: first },
    { path: '/' },
  ];
  if (fs.existsSync(new URL('../web/dist/index.html', import.meta.url))) {
    cases.push({ path: '/index.html?' + launch(second), shop: second },
      { path: '/plans?' + launch(first), shop: first }, { path: '/plans?shop=' + first });
  }
  const server = new URL('../src/server.js', import.meta.url).href;
  const sdk = new URL('../src/lib/shopify.js', import.meta.url).href;
  const child = spawnSync(process.execPath, ['--input-type=module', '-e',
    'await (' + inspectHeaders.toString() + ')(' + JSON.stringify(server) + ',' + JSON.stringify(sdk) + ')'], {
    input: JSON.stringify(cases), cwd, encoding: 'utf8', timeout: 30000,
    env: { SystemRoot: process.env.SystemRoot || '', SHOPIFY_API_SECRET: secret, SHOPIFY_API_KEY: key,
      RESEND_API_KEY: 'fixture', EMAIL_DELIVERY_ENABLED: 'false', APP_URL: 'https://test.example.invalid' },
  });
  assert.equal(child.status, 0);
  const results = child.stdout.split(/\r?\n/).filter(s => s.startsWith('check ')).map(s => JSON.parse(s.slice(6)));
  assert.equal(results.length, cases.length);
  for (const [index, result] of results.entries()) {
    const { shop, status = 200 } = cases[index];
    assert.equal(result.status, status, 'status for case ' + index);
    const ancestors = result.csp.split(';').map(s => s.trim()).filter(s => s.startsWith('frame-ancestors'));
    assert.deepEqual(ancestors, ['frame-ancestors ' + (shop ? 'https://' + shop + ' ' : '') + admin], 'case ' + index);
    assert.equal(result.frame, null);
    assert.equal(result.referrer, 'no-referrer');
    assert.match(result.csp, /script-src [^;]*https:\/\/cdn\.shopify\.com/);
    assert.match(result.csp, /connect-src [^;]*https:\/\/cdn\.shopify\.com/);
    if (status === 200) assert.match(result.cache, /no-store/);
  }
});
