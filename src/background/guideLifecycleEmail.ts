import type { Env } from '../index';
import { createEmailConfig, sendEmail } from '../utils/communication';
import { computePayloadDigest, normalizeEmail } from '../utils/supplier-onboarding';

type LifecycleEvent = 'application_pending' | 'guide_verified';

export type GuideLifecycleJob = {
  type: 'core-guide-email';
  event: LifecycleEvent;
  applicationId: string;
};

const messages = {
  application_pending: {
    subject: 'We’ve received your Tirak guide application',
    copy: 'Thanks for applying to guide with Tirak. Your application is pending review. We’ll email you when there’s an update.',
  },
  guide_verified: {
    subject: 'You’ve been verified',
    copy: 'Your Tirak guide profile has been verified. Sign in to Tirak to manage your experiences and availability.',
  },
} as const;

export function guideEmailEnabled(env: Env): boolean {
  return env.EMAIL_PROVIDER === 'resend' &&
    (env.CORE_GUIDE_EMAIL_ENABLED === 'true' ||
      (env.CORE_GUIDE_EMAIL_ENABLED !== 'false' && env.ENVIRONMENT === 'production'));
}

export async function queueGuideLifecycleEmail(
  env: Env, event: LifecycleEvent, applicationId: string,
): Promise<void> {
  if (!guideEmailEnabled(env)) return;
  try {
    await env.NOTIFICATION_QUEUE.send({ type: 'core-guide-email', event, applicationId } satisfies GuideLifecycleJob);
  } catch {
    // The dispatch can be recovered from the durable outbox.
    console.warn('Could not enqueue Core guide lifecycle email', { event });
  }
}

export async function queueVerifiedGuideEmail(env: Env, userId: string): Promise<void> {
  if (!guideEmailEnabled(env)) return;
  try {
    const app = await env.DB.prepare(`
      SELECT id FROM supplier_onboarding_applications
      WHERE mode = 'tirak' AND status = 'approved' AND approved_user_id = ?
    `).bind(userId).first<{ id: string }>();
    if (app) await queueGuideLifecycleEmail(env, 'guide_verified', app.id);
  } catch {
    console.warn('Could not resolve the Core guide lifecycle email');
  }
}

type EmailEventRow = {
  status: string;
  attempts: number;
  first_attempt_at: number | null;
  next_attempt_at: number;
  lease_until: number | null;
  payload_digest: string | null;
  application_status: string;
  application_email: string;
  user_email: string | null;
  user_status: string | null;
  email_verified: number | null;
  verification_status: string | null;
};

const retryDelay = 60;
const maxAttempts = 4;

export async function deliverGuideLifecycleEmail(env: Env, job: GuideLifecycleJob): Promise<number | null> {
  if (!guideEmailEnabled(env)) return null;
  const { applicationId, event } = job;
  const now = Date.now();
  const row = await env.DB.prepare(`
    SELECT e.*, a.status AS application_status, a.email AS application_email,
           u.email AS user_email, u.status AS user_status, u.email_verified, sp.verification_status
    FROM core_guide_email_events e
    JOIN supplier_onboarding_applications a ON a.id = e.application_id AND a.mode = 'tirak'
    LEFT JOIN users u ON u.id = a.approved_user_id AND u.user_type = 'supplier'
    LEFT JOIN supplier_profiles sp ON sp.user_id = u.id
    WHERE e.application_id = ? AND e.event = ?
  `).bind(applicationId, event).first<EmailEventRow>();
  if (!row || ['provider_accepted', 'skipped', 'needs_review'].includes(row.status)) return null;
  if ((row.lease_until ?? 0) > now || row.next_attempt_at > now) return retryDelay;

  const originalAddress = normalizeEmail(row.application_email);
  const currentAddress = row.user_email ? normalizeEmail(row.user_email) : null;
  const recipient = event === 'application_pending'
    ? (row.application_status === 'pending' ? originalAddress : null)
    : (row.application_status === 'approved' && row.verification_status === 'verified' &&
       row.user_status !== 'suspended' && (row.email_verified || currentAddress === originalAddress)
      ? currentAddress : null);
  const config = createEmailConfig(env);
  const { subject, copy } = messages[event];
  const payloadDigest = await computePayloadDigest({
    recipient, subject, copy, from: config.fromEmail, fromName: config.fromName, replyTo: config.replyTo,
  });
  const status = row.attempts >= maxAttempts ||
    (row.first_attempt_at !== null && now - row.first_attempt_at >= 23 * 3600000) ||
    (row.payload_digest !== null && row.payload_digest !== payloadDigest)
    ? 'needs_review'
    : (recipient ? 'processing' : 'skipped');
  const leaseId = crypto.randomUUID();
  const claim = await env.DB.prepare(`
    UPDATE core_guide_email_events
    SET status = ?, attempts = attempts + 1, lease_id = ?, lease_until = ?,
        payload_digest = COALESCE(payload_digest, ?), first_attempt_at = COALESCE(first_attempt_at, ?)
    WHERE application_id = ? AND event = ? AND attempts = ?
      AND status IN ('pending', 'retry_due', 'processing') AND COALESCE(lease_until, 0) <= ?
  `).bind(status, leaseId, now + retryDelay * 1000, payloadDigest, now, applicationId, event, row.attempts, now).run();
  if (claim.meta.changes !== 1 || status !== 'processing' || !recipient) return null;

  const result = await sendEmail(
    { ...config, env, idempotencyKey: `tirak-guide/${event}/${applicationId}` },
    recipient, subject,
    `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#F4EDF8">
      <tr><td align="center" style="padding:16px 8px">
        <table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#FFFFFF"
          style="max-width:600px;text-align:left;border:1px solid #E5DAED;font:16px/24px Arial,sans-serif;color:#251B33">
          <tr><td height="6" bgcolor="#FFBAA0"></td></tr>
          <tr><td style="padding:24px 20px">
            <p style="margin:0;color:#4A3580;font-size:24px;font-weight:bold">tirak</p>
            <h1 style="margin:20px 0 12px;font-size:26px;line-height:32px">${subject}</h1>
            <p style="margin:0 0 16px">${copy}</p>
            <p style="margin:0;color:#584866">The Tirak team</p>
          </td></tr>
        </table>
      </td></tr>
    </table>`,
  );
  const accepted = result.status === 'sent' && Boolean(result.providerRequestId);
  const finalStatus = accepted ? 'provider_accepted' : row.attempts + 1 >= maxAttempts ? 'needs_review' : 'retry_due';
  const saved = await env.DB.prepare(`
    UPDATE core_guide_email_events
    SET status = ?, next_attempt_at = ?, lease_id = NULL, lease_until = NULL, provider_request_id = ?
    WHERE application_id = ? AND event = ? AND lease_id = ?
  `).bind(finalStatus, accepted ? 0 : now + retryDelay * 1000, result.providerRequestId ?? null, applicationId, event, leaseId).run();
  if (saved.meta.changes !== 1) throw new Error('Core guide email outcome could not be recorded');
  return finalStatus === 'retry_due' ? retryDelay : null;
}

export async function recoverGuideLifecycleEmail(env: Env): Promise<void> {
  if (!guideEmailEnabled(env)) return;
  const now = Date.now();
  const due = await env.DB.prepare(`
    SELECT application_id, event FROM core_guide_email_events
    WHERE status IN ('pending', 'retry_due', 'processing') AND next_attempt_at <= ?
      AND COALESCE(lease_until, 0) <= ? ORDER BY next_attempt_at, application_id LIMIT 20
  `).bind(now, now).all<{ application_id: string; event: LifecycleEvent }>();
  for (const row of due.results) await queueGuideLifecycleEmail(env, row.event, row.application_id);
}
