import { Hono } from 'hono';
import { zValidator } from '@hono/zod-validator';
import { z } from 'zod';
import { authMiddleware, requireRole } from '../middleware/auth';
import { validateUUID } from '../middleware/validation';
import {
  approvedStripeCheckoutUrl, createStripeSandboxSession, matchesAttempt, stripeStagingConfigured, stripeStagingReturnOrigin,
  verifyStripeSandboxAccount, type SandboxAttempt,
} from '../services/stripeSandboxCheckout';
import type { Env, Variables } from '../index';

export const stripeSandboxCheckoutRoutes = new Hono<{ Bindings: Env; Variables: Variables }>();
stripeSandboxCheckoutRoutes.use('*', async (c, next) => {
  if (c.env.ENVIRONMENT !== 'staging' || new URL(c.req.url).origin !== 'https://api-staging.tirak.app') {
    return c.json({ error: 'not_found' }, 404);
  }
  c.header('Cache-Control', 'no-store');
  return next();
});
stripeSandboxCheckoutRoutes.use('*', authMiddleware, requireRole('customer'));

const eligibleBooking = `
  SELECT b.id, b.status, b.payment_status, f.id AS fixture_id, f.amount_satang
  FROM stripe_sandbox_checkout_fixtures f
  JOIN bookings b ON b.customer_id = f.traveler_id AND b.supplier_id = f.guide_id
    AND b.service_id = f.service_id AND b.scheduled_at = f.scheduled_at AND b.duration = f.duration_minutes
  JOIN core_qa_accounts t ON t.user_id = f.traveler_id AND t.role = 'traveler' AND t.revoked_at IS NULL
  JOIN core_qa_accounts g ON g.user_id = f.guide_id AND g.role = 'guide' AND g.revoked_at IS NULL
  WHERE b.id = ? AND b.customer_id = ? AND b.currency = 'THB'
    AND ABS(b.total_amount * 100 - f.amount_satang) <= 0.0000001
`;

interface FixtureBooking {
  id: string;
  status: string;
  payment_status: string;
  fixture_id: string;
  amount_satang: number;
}

async function findBooking(db: D1Database, id: string, userId: string) {
  return db.prepare(eligibleBooking).bind(id, userId).first<FixtureBooking>();
}

async function findAttempt(db: D1Database, bookingId: string) {
  return db.prepare('SELECT * FROM stripe_sandbox_checkout_attempts WHERE booking_id = ?')
    .bind(bookingId).first<SandboxAttempt>();
}

function checkoutStatus(booking: FixtureBooking, attempt: SandboxAttempt | null) {
  return {
    bookingId: booking.id, bookingStatus: booking.status, amountSatang: booking.amount_satang, currency: 'THB',
    paymentStatus: attempt?.status === 'settled' ? 'paid' : attempt?.status ?? 'not_started',
  };
}

stripeSandboxCheckoutRoutes.get('/:id/status', validateUUID('id'), async (c) => {
  try {
    const booking = await findBooking(c.env.DB, c.req.param('id')!, c.get('userId')!);
    if (!booking) return c.json({ error: 'not_found' }, 404);
    return c.json(checkoutStatus(booking, await findAttempt(c.env.DB, booking.id)));
  } catch {
    return c.json({ error: 'status_unavailable' }, 503);
  }
});

stripeSandboxCheckoutRoutes.post('/:id/start', validateUUID('id'), zValidator('json', z.object({
  method: z.literal('card'),
}).strict()), async (c) => {
  const env = c.env;
  if (env.STRIPE_SANDBOX_CHECKOUT_STARTS !== 'true' || !stripeStagingConfigured(env) ||
      !stripeStagingReturnOrigin(env)) {
    return c.json({ error: 'checkout_disabled' }, 503);
  }
  const userId = c.get('userId')!;
  const bookingId = c.req.param('id')!;
  const now = Math.floor(Date.now() / 1000);
  try {
    const booking = await findBooking(env.DB, bookingId, userId);
    if (!booking) return c.json({ error: 'not_found' }, 404);
    if (booking.status !== 'confirmed' || booking.payment_status !== 'pending') {
      return c.json({ error: 'booking_not_payable' }, 409);
    }

    await verifyStripeSandboxAccount(env);
    // The provider's minimum expiry is measured when it receives the request.
    // A fixed launch margin keeps idempotent retries on the same payload.
    const expiresAt = now + 31 * 60;
    const claimed = await env.DB.prepare(`
      INSERT INTO stripe_sandbox_checkout_attempts
        (id, fixture_id, booking_id, amount_satang, stripe_account_id, expires_at, created_at)
      SELECT ?, candidate.fixture_id, candidate.id, candidate.amount_satang, ?, ?, ?
      FROM (${eligibleBooking}) candidate
      WHERE candidate.status = 'confirmed' AND candidate.payment_status = 'pending'
        AND NOT EXISTS (SELECT 1 FROM payment_attempts WHERE booking_id = candidate.id)
        AND EXISTS (SELECT 1 FROM bookings WHERE id = candidate.id
          AND datetime(scheduled_at) > datetime('now', '+7 hours'))
      ON CONFLICT DO NOTHING
    `).bind(crypto.randomUUID(), env.STRIPE_SANDBOX_ACCOUNT_ID, expiresAt, now, bookingId, userId).run();
    if (!claimed.success) return c.json({ error: 'checkout_unavailable' }, 503);

    const attempt = await findAttempt(env.DB, bookingId);
    if (!attempt || attempt.stripe_account_id !== env.STRIPE_SANDBOX_ACCOUNT_ID) {
      return c.json({ error: 'booking_not_payable' }, 409);
    }
    if (attempt.status === 'open' && attempt.expires_at > now) {
      const checkoutUrl = approvedStripeCheckoutUrl(attempt.checkout_url);
      if (checkoutUrl) return c.json({ ...checkoutStatus(booking, attempt), checkoutUrl });
    }
    if (attempt.status !== 'creating' || now - attempt.created_at > 30) {
      return c.json(checkoutStatus(booking, attempt), 202);
    }

    const session = await createStripeSandboxSession(env, attempt);
    const checkoutUrl = approvedStripeCheckoutUrl(session.url);
    if (!checkoutUrl || !matchesAttempt(session, attempt) || session.status !== 'open') {
      return c.json(checkoutStatus(booking, attempt), 202);
    }
    await env.DB.prepare(`
      UPDATE stripe_sandbox_checkout_attempts SET session_id = ?, checkout_url = ?, status = 'open'
      WHERE id = ? AND status = 'creating' AND session_id IS NULL
    `).bind(session.id, checkoutUrl, attempt.id).run();
    const current = await findAttempt(env.DB, bookingId);
    if (!current || current.session_id !== session.id) return c.json(checkoutStatus(booking, attempt), 202);
    return c.json({
      ...checkoutStatus(booking, current),
      ...(current.status === 'open' ? { checkoutUrl } : {}),
    });
  } catch {
    return c.json({ error: 'checkout_outcome_unresolved' }, 503);
  }
});
