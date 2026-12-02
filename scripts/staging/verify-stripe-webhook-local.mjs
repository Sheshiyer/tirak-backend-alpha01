import assert from 'node:assert/strict';
import { createHmac, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { makeRuntime } from '../core-qa/run-local-runtime.mjs';

const [bundle] = process.argv.slice(2);
if (!bundle) throw new Error('Supply the staging dry-run bundle path.');

const directory = await mkdtemp(join(tmpdir(), 'tirak-stripe-webhook-'));
const key = 'whsec_' + randomBytes(32).toString('hex');
const apiVersion = '2025-02-24.acacia';
const body = JSON.stringify({
  id: 'evt_workerFixture1', object: 'event', api_version: apiVersion,
  created: Math.floor(Date.now() / 1000), livemode: false, type: 'checkout.session.completed',
  data: { object: { id: 'cs_test_workerFixture1', object: 'checkout.session', livemode: false } },
});
let worker;
try {
  worker = await makeRuntime(resolve(bundle), directory, randomBytes(32).toString('hex'), {
    bindings: { ENVIRONMENT: 'staging', STRIPE_WEBHOOK_SIGNING_SECRET: key, STRIPE_WEBHOOK_API_VERSION: apiVersion },
    outboundService: () => new Response('Outbound requests disabled', { status: 403 }),
  });
  const db = await worker.getD1Database('DB');
  const migration = await readFile(new URL('./stripe-sandbox-webhook-inbox.sql', import.meta.url), 'utf8');
  await db.prepare(migration).run();
  const url = 'https://api-staging.tirak.app/api/payments/webhooks/stripe';
  const post = async (signature) => {
    const response = await worker.dispatchFetch(url, {
      method: 'POST', body, headers: signature ? { 'Stripe-Signature': signature } : {},
    });
    return [response.status, await response.json()];
  };
  const time = Math.floor(Date.now() / 1000);
  const signature = `t=${time},v1=${createHmac('sha256', key).update(`${time}.${body}`).digest('hex')}`;
  assert.equal((await post())[0], 400);
  assert.deepEqual(await post(signature), [200, { received: true }]);
  assert.deepEqual(await post(signature), [200, { received: true, replay: true }]);
  assert.equal(await db.prepare('SELECT count(*) AS total FROM stripe_sandbox_webhook_inbox').first('total'), 1);
  console.log('Local Worker and D1 verified: unsigned rejected, signed accepted, replay acknowledged, one stored row.');
} finally {
  await worker?.dispose();
  await rm(directory, { recursive: true, force: true });
}
