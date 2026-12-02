import { Hono } from 'hono';
import { z } from 'zod';
import type { Env } from '../index';
import { stripeStagingConfigured } from '../services/stripeSandboxCheckout';
import { processStripeSandboxSettlements } from '../background/stripeSandboxSettlement';

const MAX_BODY_BYTES = 256 * 1024;
const MAX_SIGNATURE_HEADER_BYTES = 1024;
const MAX_SIGNATURE_AGE_SECONDS = 300;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });
const stripeEvent = z.object({
  id: z.string().regex(/^evt_[a-zA-Z0-9]+$/).max(128),
  object: z.literal('event'),
  livemode: z.literal(false),
  account: z.undefined(),
  context: z.undefined(),
  created: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  api_version: z.string(),
  type: z.enum(['checkout.session.completed', 'checkout.session.expired']),
  data: z.object({
    object: z.object({
      id: z.string().regex(/^cs_test_[a-zA-Z0-9]+$/).max(160),
      object: z.literal('checkout.session'),
      livemode: z.literal(false),
    }),
  }),
});

async function readBoundedBody(request: Request): Promise<Uint8Array<ArrayBuffer> | null> {
  if (!request.body) return null;
  const reader = request.body.getReader();
  const bytes = new Uint8Array(MAX_BODY_BYTES);
  let length = 0;

  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return bytes.subarray(0, length);
      if (length + value.byteLength > MAX_BODY_BYTES) {
        void reader.cancel().catch(() => {});
        return null;
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
  } finally {
    reader.releaseLock();
  }
}

async function verifyStripeSignature(raw: Uint8Array<ArrayBuffer>, header: string, secret: string): Promise<boolean> {
  const parts = header.split(',').map(part => part.trim());
  const timestamps = parts.filter(part => part.startsWith('t='));
  const timestamp = timestamps[0]?.slice(2);
  if (timestamps.length !== 1 || !timestamp || !/^\d{1,12}$/.test(timestamp) ||
      Math.abs(Date.now() / 1000 - Number(timestamp)) > MAX_SIGNATURE_AGE_SECONDS) return false;

  const prefix = encoder.encode(timestamp + '.');
  const message = new Uint8Array(prefix.length + raw.length);
  message.set(prefix);
  message.set(raw, prefix.length);
  const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);

  for (const part of parts) {
    if (!/^v1=[a-f0-9]{64}$/.test(part)) continue;
    const signature = Uint8Array.from(part.slice(3).match(/../g) ?? [], hex => parseInt(hex, 16));
    if (await crypto.subtle.verify('HMAC', key, signature, message)) return true;
  }
  return false;
}

export const stripeWebhookRoutes = new Hono<{ Bindings: Env }>();

stripeWebhookRoutes.post('/', async (c) => {
  if (c.env.ENVIRONMENT !== 'staging' || new URL(c.req.url).origin !== 'https://api-staging.tirak.app') {
    return c.json({ error: 'not_found' }, 404);
  }

  const { STRIPE_WEBHOOK_SIGNING_SECRET: secret, STRIPE_WEBHOOK_API_VERSION: apiVersion, DB } = c.env;
  if (!secret || !/^whsec_[a-zA-Z0-9]+$/.test(secret) || !apiVersion ||
      !/^\d{4}-\d{2}-\d{2}(?:\.[a-z]+)?$/.test(apiVersion)) {
    return c.json({ error: 'receiver_unconfigured' }, 503);
  }

  const signature = c.req.header('Stripe-Signature');
  if (!signature || signature.length > MAX_SIGNATURE_HEADER_BYTES) return c.json({ error: 'invalid_signature' }, 400);
  const declaredSize = Number(c.req.header('Content-Length'));
  if (declaredSize > MAX_BODY_BYTES) return c.json({ error: 'body_too_large' }, 413);

  let event: z.infer<typeof stripeEvent>;
  try {
    const raw = await readBoundedBody(c.req.raw);
    if (!raw) return c.json({ error: 'missing_or_oversize_body' }, 413);
    if (!await verifyStripeSignature(raw, signature, secret)) return c.json({ error: 'invalid_signature' }, 400);
    const parsed = stripeEvent.safeParse(JSON.parse(decoder.decode(raw)));
    if (!parsed.success || parsed.data.api_version !== apiVersion) return c.json({ error: 'unsupported_event' }, 400);
    event = parsed.data;
  } catch {
    return c.json({ error: 'invalid_event' }, 400);
  }

  const sessionId = event.data.object.id;
  const retryReconciliation = () => {
    if (stripeStagingConfigured(c.env)) {
      c.executionCtx.waitUntil(processStripeSandboxSettlements(c.env).catch(() => {
        console.warn('Stripe sandbox inbox reconciliation unavailable');
      }));
    }
  };
  try {
    const written = await DB.prepare(`
      INSERT INTO stripe_sandbox_webhook_inbox (event_id, event_type, checkout_session_id, event_created, api_version)
      VALUES (?, ?, ?, ?, ?) ON CONFLICT (event_id) DO NOTHING
    `).bind(event.id, event.type, sessionId, event.created, apiVersion).run();
    if (!written.success) return c.json({ error: 'inbox_unavailable' }, 503);
    if (written.meta.changes === 1) {
      retryReconciliation();
      return c.json({ received: true });
    }

    const existing = await DB.prepare(`
      SELECT event_type, checkout_session_id, event_created, api_version
      FROM stripe_sandbox_webhook_inbox WHERE event_id = ?
    `).bind(event.id).first<{ event_type: string; checkout_session_id: string; event_created: number; api_version: string }>();
    if (!existing) return c.json({ error: 'inbox_unavailable' }, 503);
    if (existing.event_type !== event.type || existing.checkout_session_id !== sessionId ||
        existing.event_created !== event.created || existing.api_version !== apiVersion) {
      return c.json({ error: 'event_identity_conflict' }, 409);
    }
    retryReconciliation();
    return c.json({ received: true, replay: true });
  } catch {
    return c.json({ error: 'inbox_unavailable' }, 503);
  }
});
