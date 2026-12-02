import type { Env } from '../index';
import {
  matchesAttempt, retrieveStripeSandboxSession, stripeStagingConfigured, verifyStripeSandboxAccount,
  type SandboxAttempt,
} from '../services/stripeSandboxCheckout';

interface PendingEvent extends SandboxAttempt {
  event_id: string;
  event_type: 'checkout.session.completed' | 'checkout.session.expired';
}

export async function processStripeSandboxSettlements(env: Env): Promise<void> {
  if (!stripeStagingConfigured(env)) return;
  const batch = await env.DB.prepare(`
    SELECT a.*, e.event_id, e.event_type
    FROM stripe_sandbox_webhook_inbox e
    JOIN stripe_sandbox_checkout_attempts a ON a.session_id = e.checkout_session_id
    WHERE a.stripe_account_id = ? AND a.status = 'open'
    ORDER BY e.received_at, e.event_id LIMIT 10
  `).bind(env.STRIPE_SANDBOX_ACCOUNT_ID).all<PendingEvent>();
  if (!batch.results?.length) return;
  await verifyStripeSandboxAccount(env);
  for (const item of batch.results) {
    try {
      const session = await retrieveStripeSandboxSession(env, item.session_id!);
      if (!matchesAttempt(session, item)) continue;
      const intent = session.payment_intent;
      if (item.event_type === 'checkout.session.completed' && session.status === 'complete' &&
          session.payment_status === 'paid' && intent && typeof intent === 'object' &&
          intent.status === 'succeeded' && intent.amount_received === item.amount_satang) {
        // The staging SQL trigger commits the status, booking projection and outbox with the ledger insert.
        await env.DB.prepare(`
          INSERT INTO stripe_sandbox_settlements
            (booking_id, attempt_id, stripe_account_id, session_id, payment_intent_id, amount_satang, currency, event_id)
          SELECT a.booking_id, a.id, a.stripe_account_id, a.session_id, ?, a.amount_satang, 'THB', ?
          FROM stripe_sandbox_checkout_attempts a
          JOIN bookings b ON b.id = a.booking_id
          WHERE a.id = ? AND a.status = 'open' AND b.status IN ('confirmed', 'in_progress', 'completed')
            AND b.payment_status = 'pending'
          ON CONFLICT DO NOTHING
        `).bind(intent.id, item.event_id, item.id).run();
      } else if (item.event_type === 'checkout.session.expired' && session.status === 'expired' &&
          session.payment_status === 'unpaid' && intent === null) {
        await env.DB.batch([
          env.DB.prepare(`
            INSERT INTO stripe_sandbox_applied_expiry (event_id, attempt_id)
            SELECT ?, id FROM stripe_sandbox_checkout_attempts WHERE id = ? AND status = 'open'
            ON CONFLICT DO NOTHING
          `).bind(item.event_id, item.id),
          env.DB.prepare(`
            UPDATE stripe_sandbox_checkout_attempts SET status = 'expired', checkout_url = NULL
            WHERE id = ? AND status = 'open' AND EXISTS (
              SELECT 1 FROM stripe_sandbox_applied_expiry WHERE event_id = ? AND attempt_id = ?
            )
          `).bind(item.id, item.event_id, item.id),
        ]);
      }
    } catch {
      console.warn('Stripe sandbox event reconciliation deferred');
    }
  }
}
