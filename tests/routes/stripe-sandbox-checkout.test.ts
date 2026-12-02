import { randomBytes, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import worker, { type Env } from '@/index';
import { generateJWT } from '@/utils/auth';
import { processStripeSandboxSettlements } from '@/background/stripeSandboxSettlement';
import { commsDatabase } from '../helpers/comms-sqlite';

const sql = (name: string) => readFileSync(new URL('../../scripts/staging/' + name, import.meta.url), 'utf8');
const host = 'https://api-staging.tirak.app';
const account = 'acct_fixture';
const qaUser = randomUUID();
const outsider = randomUUID();
const guide = randomUUID();
const booking = randomUUID();
const service = randomUUID();
const origin = host + '/api/payments/stripe-checkout/' + booking;

describe('staging Checkout route and consumer', () => {
  let store: ReturnType<typeof commsDatabase>;
  let env: Env;
  let provider: ReturnType<typeof vi.fn>;
  let providerStatus = 'open';
  let expectedAmount = 123456;
  let checkoutParams: URLSearchParams;

  beforeEach(() => {
    store = commsDatabase(`
      CREATE TABLE users (id TEXT PRIMARY KEY, user_type TEXT, status TEXT);
      CREATE TABLE supplier_services (id TEXT PRIMARY KEY);
      CREATE TABLE bookings (id TEXT PRIMARY KEY, customer_id TEXT, supplier_id TEXT, service_id TEXT, scheduled_at TEXT,
        duration INTEGER, total_amount REAL, currency TEXT, status TEXT, payment_status TEXT, updated_at TEXT);
      CREATE TABLE payment_attempts (booking_id TEXT);
      CREATE TABLE core_qa_accounts (user_id TEXT, role TEXT, revoked_at TEXT);
    ` + sql('stripe-sandbox-webhook-inbox.sql') + sql('stripe-sandbox-checkout.sql'));
    const db = store.sqlite;
    db.prepare("INSERT INTO users VALUES (?, 'customer', 'active'), (?, 'customer', 'active'), (?, 'supplier', 'active')")
      .run(qaUser, outsider, guide);
    db.prepare('INSERT INTO supplier_services VALUES (?)').run(service);
    db.prepare("INSERT INTO core_qa_accounts VALUES (?, 'traveler', NULL), (?, 'guide', NULL)").run(qaUser, guide);
    db.prepare("INSERT INTO bookings VALUES (?, ?, ?, ?, '2099-01-18 09:30:00', 60, 1234.56, 'THB', 'confirmed', 'pending', NULL)")
      .run(booking, qaUser, guide, service);
    db.prepare("INSERT INTO stripe_sandbox_checkout_fixtures VALUES ('test-fixture', ?, ?, ?, '2099-01-18 09:30:00', 60, 123456)")
      .run(qaUser, guide, service);
    env = {
      DB: store.db, ENVIRONMENT: 'staging', PAYMENT_MODE: 'disabled', STRIPE_SANDBOX_CHECKOUT_STARTS: 'true',
      STRIPE_SANDBOX_ACCOUNT_ID: account, STRIPE_SANDBOX_API_KEY: 'rk_test_' + randomBytes(24).toString('hex'),
      STRIPE_WEBHOOK_API_VERSION: '2025-02-24.acacia', STRIPE_CHECKOUT_RETURN_ORIGIN: 'https://staging.tirak.app',
      FRONTEND_URLS: 'https://staging.tirak.app',
      JWT_SECRET: randomBytes(32).toString('hex'),
    } as unknown as Env;
    providerStatus = 'open';
    expectedAmount = 123456;
    provider = vi.fn(async (url: string, request: RequestInit) => {
      if (url.endsWith('/account')) return Response.json({ id: account });
      if (request.method === 'POST') checkoutParams = request.body as URLSearchParams;
      return Response.json({
        id: 'cs_test_fixture1', object: 'checkout.session', livemode: false, mode: 'payment', status: providerStatus,
        payment_status: providerStatus === 'complete' ? 'paid' : 'unpaid', currency: 'thb', amount_total: expectedAmount,
        url: 'https://checkout.stripe.com/g/pay/cs_test_fixture1', expires_at: Number(checkoutParams.get('expires_at')),
        client_reference_id: booking, metadata: { tirak_attempt_id: checkoutParams.get('metadata[tirak_attempt_id]') },
        payment_intent: providerStatus === 'complete' ? {
          id: 'pi_fixture1', object: 'payment_intent', livemode: false, status: 'succeeded', currency: 'thb', amount_received: expectedAmount,
        } : null,
      });
    });
    vi.stubGlobal('fetch', provider);
  });

  afterEach(() => { vi.unstubAllGlobals(); store.sqlite.close(); });

  async function request(action: 'start' | 'status', id = qaUser, body = { method: 'card' }) {
    const token = await generateJWT({ sub: id }, env.JWT_SECRET);
    return worker.fetch(new Request(origin + '/' + action, {
      method: action === 'start' ? 'POST' : 'GET', headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: action === 'start' ? JSON.stringify(body) : null,
    }), env);
  }

  const count = (table: string) => store.sqlite.prepare('SELECT COUNT(*) AS total FROM ' + table).get()?.total;
  function inbox(type: string) {
    store.sqlite.prepare('INSERT INTO stripe_sandbox_webhook_inbox (event_id,event_type,checkout_session_id,event_created,api_version) VALUES (?,?,?,?,?)')
      .run('evt_fixture1', type, 'cs_test_fixture1', 1, env.STRIPE_WEBHOOK_API_VERSION!);
  }

  it('checks configuration, ownership, and payment fields before contacting Stripe', async () => {
    expect((await request('start', outsider)).status).toBe(404);
    expect((await request('status', outsider)).status).toBe(404);
    expect((await request('start', qaUser, { method: 'card', amount: 1 } as never)).status).toBe(400);
    env.STRIPE_CHECKOUT_RETURN_ORIGIN = 'https://unapproved.example.invalid';
    expect((await request('start')).status).toBe(503);
    env.FRONTEND_URLS = 'https://staging.tirak.app/path';
    env.STRIPE_CHECKOUT_RETURN_ORIGIN = env.FRONTEND_URLS;
    expect((await request('start')).status).toBe(503);
    env.FRONTEND_URLS = env.STRIPE_CHECKOUT_RETURN_ORIGIN = 'https://staging.tirak.app';
    env.STRIPE_SANDBOX_CHECKOUT_STARTS = 'false';
    expect((await request('start')).status).toBe(503);
    expect(provider).not.toHaveBeenCalled();
  });

  it('uses a server quote, resumes the same session, and blocks legacy attempts and cancellation', async () => {
    expect((await request('start')).status).toBe(200);
    const response = await request('start');
    expect(await response.json()).toMatchObject({ amountSatang: 123456, currency: 'THB', paymentStatus: 'open' });
    expect(provider.mock.calls.filter(([, options]) => options.method === 'POST')).toHaveLength(1);
    expect(checkoutParams.get('line_items[0][price_data][unit_amount]')).toBe('123456');
    expect(checkoutParams.get('success_url')).toBe('https://staging.tirak.app/stripe-checkout/return?bookingId=' + booking);
    expect(checkoutParams.get('cancel_url')).toBe('https://staging.tirak.app/stripe-checkout/cancel?bookingId=' + booking);
    expect(checkoutParams.get('payment_method_types[0]')).toBe('card');
    expect(() => store.sqlite.prepare('INSERT INTO payment_attempts VALUES (?)').run(booking)).toThrow();
    expect(() => store.sqlite.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(booking)).toThrow();
  });

  it('requires canonical paid state and atomically projects a single matched settlement', async () => {
    expect((await request('start')).status).toBe(200);
    inbox('checkout.session.completed');
    await processStripeSandboxSettlements(env);
    expect(count('stripe_sandbox_settlements')).toBe(0);
    providerStatus = 'complete';
    expectedAmount = 100;
    await processStripeSandboxSettlements(env);
    expect(count('stripe_sandbox_settlements')).toBe(0);
    expectedAmount = 123456;
    await Promise.all([processStripeSandboxSettlements(env), processStripeSandboxSettlements(env)]);
    expect(count('stripe_sandbox_settlements')).toBe(1);
    expect(count('stripe_sandbox_settlement_outbox')).toBe(1);
    expect(store.sqlite.prepare('SELECT status, payment_status FROM bookings').get()).toEqual({ status: 'confirmed', payment_status: 'completed' });
    expect(await (await request('status')).json()).toMatchObject({ bookingStatus: 'confirmed', paymentStatus: 'paid' });
  });

  it('leaves settlement and booking unchanged if the outbox insert fails', async () => {
    expect((await request('start')).status).toBe(200);
    inbox('checkout.session.completed');
    providerStatus = 'complete';
    store.sqlite.exec(`CREATE TRIGGER fail_test_outbox BEFORE INSERT ON stripe_sandbox_settlement_outbox
      BEGIN SELECT RAISE(ABORT, 'fixture failure'); END;`);
    await processStripeSandboxSettlements(env);
    expect(count('stripe_sandbox_settlements')).toBe(0);
    expect(await (await request('status')).json()).toMatchObject({ paymentStatus: 'open' });
    expect(store.sqlite.prepare('SELECT payment_status FROM bookings').get()).toEqual({ payment_status: 'pending' });
  });

  it('binds simultaneous starts to one provider idempotency key', async () => {
    const results = await Promise.all([request('start'), request('start')]);
    expect(results.map(result => result.status)).toEqual([200, 200]);
    const keys = provider.mock.calls.filter(([, options]) => options.method === 'POST')
      .map(([, options]) => options.headers['Idempotency-Key']);
    expect(keys.length).toBeGreaterThan(0);
    expect(new Set(keys).size).toBe(1);
    expect(count('stripe_sandbox_checkout_attempts')).toBe(1);
  });

  it('releases only the attempt on canonical expiry and leaves cancellation to the booking flow', async () => {
    expect((await request('start')).status).toBe(200);
    inbox('checkout.session.expired');
    providerStatus = 'expired';
    await processStripeSandboxSettlements(env);
    expect(count('stripe_sandbox_applied_expiry')).toBe(1);
    expect(count('stripe_sandbox_settlements')).toBe(0);
    expect(await (await request('status')).json()).toMatchObject({ bookingStatus: 'confirmed', paymentStatus: 'expired' });
    expect(() => store.sqlite.prepare("UPDATE bookings SET status = 'cancelled' WHERE id = ?").run(booking)).not.toThrow();
  });
});
