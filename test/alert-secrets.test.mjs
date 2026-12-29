import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, readdirSync } from 'node:fs';
import { assertWebhookSecret, sendTelegram } from '../supabase/functions/_shared/secrets.mjs';

const realFetch = globalThis.fetch;
const realError = console.error;
let env;
let logged;
beforeEach(() => {
  env = {
    SUPABASE_URL: 'https://db.test',
    SUPABASE_SERVICE_ROLE_KEY: 'svc',
    TELEGRAM_BOT_TOKEN: 'bot-token',
  };
  globalThis.Deno = { env: { get: (k) => env[k] } };
  logged = '';
  console.error = (...a) => (logged += a.join(' '));
});
afterEach(() => {
  globalThis.fetch = realFetch;
  console.error = realError;
  delete globalThis.Deno;
});
const call = (code) =>
  new Request('https://fn.test', { headers: code ? { 'x-webhook-secret': code } : {} });

test('a call is accepted only when the database says the code is right', async () => {
  globalThis.fetch = async (url, init) => {
    assert.equal(url, 'https://db.test/rest/v1/rpc/check_alert_secret');
    return Response.json(JSON.parse(init.body).p_secret === 'right');
  };
  assert.equal(await assertWebhookSecret(call('right')), true);
  assert.equal(await assertWebhookSecret(call('wrong')), false);
});

test('no code, or a database error, is refused', async () => {
  globalThis.fetch = async () => assert.fail('should not ask');
  assert.equal(await assertWebhookSecret(call()), false);
  globalThis.fetch = async () => new Response('down', { status: 503 });
  assert.equal(await assertWebhookSecret(call('right')), false);
});

test('sendTelegram reports refusals and never logs the bot token', async () => {
  globalThis.fetch = async () => new Response('{"ok":true}');
  assert.equal(await sendTelegram('hi'), true);
  globalThis.fetch = async () => new Response('chat was upgraded', { status: 400 });
  assert.equal(await sendTelegram('hi'), false);
  assert.match(logged, /chat was upgraded/);
  globalThis.fetch = async (url) => {
    throw new TypeError(`failed: ${url}`);
  };
  assert.equal(await sendTelegram('hi'), false);
  assert.doesNotMatch(logged, /bot-token/);
  env.TELEGRAM_BOT_TOKEN = undefined;
  assert.equal(await sendTelegram('hi'), false);
});

test('every alert function waits for the code check', () => {
  const dir = new URL('../supabase/functions/', import.meta.url);
  for (const name of readdirSync(dir).filter((d) => d !== '_shared')) {
    const src = readFileSync(new URL(`${name}/index.ts`, dir), 'utf8');
    assert.match(src, /if \(!\(await assertWebhookSecret\(req\)\)\)/, name);
  }
});
