import { z } from 'zod';
import type { Env } from '../index';

const providerSession = z.object({
  id: z.string().regex(/^cs_test_[A-Za-z0-9]+$/),
  object: z.literal('checkout.session'),
  livemode: z.literal(false),
  mode: z.literal('payment'),
  status: z.enum(['open', 'complete', 'expired']),
  payment_status: z.enum(['paid', 'unpaid', 'no_payment_required']),
  currency: z.literal('thb'),
  amount_total: z.number().int().positive(),
  url: z.string().nullable(),
  expires_at: z.number().int().positive(),
  client_reference_id: z.string(),
  metadata: z.object({ tirak_attempt_id: z.string() }),
  payment_intent: z.union([
    z.string(),
    z.null(),
    z.object({
      id: z.string().regex(/^pi_[A-Za-z0-9]+$/),
      object: z.literal('payment_intent'),
      livemode: z.literal(false),
      status: z.string(),
      currency: z.literal('thb'),
      amount_received: z.number().int().nonnegative(),
    }),
  ]),
});

export function stripeStagingConfigured(env: Env): boolean {
  return env.ENVIRONMENT === 'staging' && env.PAYMENT_MODE === 'disabled' &&
    /^(?:sk|rk)_test_[A-Za-z0-9]+$/.test(env.STRIPE_SANDBOX_API_KEY ?? '') &&
    /^acct_[A-Za-z0-9]+$/.test(env.STRIPE_SANDBOX_ACCOUNT_ID ?? '') &&
    /^\d{4}-\d{2}-\d{2}(?:\.[a-z]+)?$/.test(env.STRIPE_WEBHOOK_API_VERSION ?? '');
}

async function stripeRequest(env: Env, path: string, params?: URLSearchParams, idempotencyKey?: string) {
  if (!stripeStagingConfigured(env)) throw new Error('Stripe sandbox is unconfigured');
  const response = await fetch('https://api.stripe.com/v1/' + path, {
    method: params ? 'POST' : 'GET',
    headers: {
      Authorization: 'Bearer ' + env.STRIPE_SANDBOX_API_KEY,
      'Stripe-Version': env.STRIPE_WEBHOOK_API_VERSION!,
      ...(params ? { 'Content-Type': 'application/x-www-form-urlencoded' } : {}),
      ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
    },
    body: params,
    redirect: 'manual',
    signal: AbortSignal.timeout(6000),
  });
  if (!response.ok) throw new Error('Stripe sandbox request unresolved');
  return response.json();
}

export async function verifyStripeSandboxAccount(env: Env) {
  const response = z.object({ id: z.string() }).parse(await stripeRequest(env, 'account'));
  if (response.id !== env.STRIPE_SANDBOX_ACCOUNT_ID) throw new Error('Stripe sandbox account mismatch');
}

export interface SandboxAttempt {
  id: string;
  booking_id: string;
  stripe_account_id: string;
  amount_satang: number;
  session_id: string | null;
  checkout_url: string | null;
  expires_at: number;
  created_at: number;
  status: 'creating' | 'open' | 'expired' | 'settled';
}

export function matchesAttempt(session: z.infer<typeof providerSession>, attempt: SandboxAttempt): boolean {
  return (!attempt.session_id || session.id === attempt.session_id) &&
    session.amount_total === attempt.amount_satang &&
    session.client_reference_id === attempt.booking_id &&
    session.metadata.tirak_attempt_id === attempt.id && session.expires_at === attempt.expires_at;
}

export function stripeStagingReturnOrigin(env: Env): string | null {
  const origin = env.STRIPE_CHECKOUT_RETURN_ORIGIN;
  if (env.ENVIRONMENT !== 'staging' || !origin ||
      !env.FRONTEND_URLS?.split(',').some(value => value.trim() === origin)) {
    return null;
  }
  try {
    const url = new URL(origin);
    return url.protocol === 'https:' && url.origin === origin ? origin : null;
  } catch {
    return null;
  }
}

export async function createStripeSandboxSession(env: Env, attempt: SandboxAttempt) {
  const origin = stripeStagingReturnOrigin(env);
  if (!origin) {
    throw new Error('Checkout return origin is unconfigured');
  }
  const returnUrl = new URL('/stripe-checkout/return', origin);
  const cancelUrl = new URL('/stripe-checkout/cancel', origin);
  returnUrl.searchParams.set('bookingId', attempt.booking_id);
  cancelUrl.searchParams.set('bookingId', attempt.booking_id);
  const params = new URLSearchParams({
    mode: 'payment',
    'payment_method_types[0]': 'card',
    'adaptive_pricing[enabled]': 'false',
    'line_items[0][price_data][currency]': 'thb',
    'line_items[0][price_data][product_data][name]': 'Tirak Core sandbox booking',
    'line_items[0][price_data][unit_amount]': String(attempt.amount_satang),
    'line_items[0][quantity]': '1',
    client_reference_id: attempt.booking_id,
    'metadata[tirak_attempt_id]': attempt.id,
    expires_at: String(attempt.expires_at),
    success_url: returnUrl.href,
    cancel_url: cancelUrl.href,
  });
  return providerSession.parse(await stripeRequest(env, 'checkout/sessions', params, 'tirak-staging-checkout-' + attempt.id));
}

export function approvedStripeCheckoutUrl(value: string | null): string | null {
  if (!value) return null;
  try {
    const url = new URL(value);
    return url.origin === 'https://checkout.stripe.com' && !url.username && !url.password &&
      /^\/[cg]\/pay\/cs_test_[A-Za-z0-9]+$/.test(url.pathname) ? value : null;
  } catch {
    return null;
  }
}

export async function retrieveStripeSandboxSession(env: Env, sessionId: string) {
  if (!/^cs_test_[A-Za-z0-9]+$/.test(sessionId)) throw new Error('Invalid sandbox session');
  return providerSession.parse(await stripeRequest(env, 'checkout/sessions/' + sessionId + '?expand%5B%5D=payment_intent'));
}
