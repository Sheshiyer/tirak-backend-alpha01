import { createHmac, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import worker, { type Env } from '@/index';
import { commsDatabase } from '../helpers/comms-sqlite';

const signingKey = 'whsec_' + randomBytes(32).toString('hex');
const apiVersion = '2025-02-24.acacia';
const endpoint = 'https://api-staging.tirak.app/api/payments/webhooks/stripe';
const event = {
  id: 'evt_fixture1', object: 'event', livemode: false, created: 1770000000,
  api_version: apiVersion, type: 'checkout.session.completed',
  data: { object: { id: 'cs_test_fixture1', object: 'checkout.session', livemode: false } },
};
const raw = JSON.stringify(event, null, 2);
const migration = readFileSync(new URL('../../scripts/staging/stripe-sandbox-webhook-inbox.sql', import.meta.url), 'utf8');

function header(body: string, time = Math.floor(Date.now() / 1000)) {
  return `t=${time},v1=${createHmac('sha256', signingKey).update(`${time}.${body}`).digest('hex')}`;
}

describe('Stripe sandbox staging inbox', () => {
  let store: ReturnType<typeof commsDatabase>;
  let env: Env;
  beforeEach(() => {
    store = commsDatabase(migration);
    env = { ENVIRONMENT: 'staging', DB: store.db, STRIPE_WEBHOOK_SIGNING_SECRET: signingKey,
      STRIPE_WEBHOOK_API_VERSION: apiVersion } as unknown as Env;
  });
  afterEach(() => store.sqlite.close());

  const post = (body: string, signature: string | null = header(body), url = endpoint) =>
    worker.fetch(new Request(url, {
      method: 'POST', headers: signature === null ? {} : { 'Stripe-Signature': signature }, body,
    }), env);
  const count = () => store.sqlite.prepare('SELECT count(*) AS total FROM stripe_sandbox_webhook_inbox').get()?.total;

  it('persists exactly one event across concurrent signed deliveries', async () => {
    const replies = await Promise.all([post(raw), post(raw), post(raw)]);
    expect(replies.map(response => response.status)).toEqual([200, 200, 200]);
    const receipts = await Promise.all(replies.map(response => response.json() as Promise<{ replay?: boolean }>));
    expect(receipts.filter(receipt => receipt.replay === true)).toHaveLength(2);
    expect(count()).toBe(1);
    expect((await post(JSON.stringify({ ...event, id: 'evt_fixture2', type: 'checkout.session.expired' }))).status).toBe(200);
    expect(count()).toBe(2);
  });

  it('rejects unsigned, stale, modified, live, and mismatched-version events', async () => {
    expect((await post(raw, null)).status).toBe(400);
    expect((await post(raw, header(raw, Math.floor(Date.now() / 1000) - 600))).status).toBe(400);
    expect((await post(JSON.stringify(event), header(raw))).status).toBe(400);
    expect((await post(JSON.stringify({ ...event, livemode: true }))).status).toBe(400);
    expect((await post(JSON.stringify({ ...event, api_version: '2024-12-18.acacia' }))).status).toBe(400);
    expect(count()).toBe(0);
  });

  it('rejects other origins and environments and holds when unconfigured', async () => {
    expect((await post(raw, header(raw), endpoint.replace('api-staging.tirak.app', 'api.tirak.app'))).status).toBe(404);
    env.ENVIRONMENT = 'production';
    expect((await post(raw)).status).toBe(404);
    env.ENVIRONMENT = 'staging';
    env.STRIPE_WEBHOOK_SIGNING_SECRET = undefined;
    expect((await post(raw)).status).toBe(503);
    expect(count()).toBe(0);
  });

  it('rejects oversized requests and conflicting event IDs and remains retryable on storage failure', async () => {
    expect((await post('x'.repeat(256 * 1024 + 1))).status).toBe(413);
    expect((await post(raw)).status).toBe(200);
    expect((await post(JSON.stringify({ ...event, type: 'checkout.session.expired' }))).status).toBe(409);
    expect(count()).toBe(1);
    const empty = commsDatabase('');
    try {
      env.DB = empty.db as unknown as D1Database;
      expect((await post(raw)).status).toBe(503);
    } finally {
      empty.sqlite.close();
    }
  });
});
