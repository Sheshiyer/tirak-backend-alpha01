import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { jwt } from 'hono/jwt';
import { authRoutes } from './routes/auth';
import { passwordResetPageRoutes } from './routes/passwordResetPage';
import { userRoutes } from './routes/users';
import { supplierRoutes } from './routes/suppliers';
import { supplierOnboardingRoutes } from './routes/supplierOnboarding';
import { supportRequestRoutes } from './routes/supportRequests';
import { customerRoutes } from './routes/customers';
import { uploadRoutes } from './routes/uploads';
import { publicRoutes } from './routes/public';
import { chatRoutes } from './routes/chat';
import { adminRoutes } from './routes/admin';
import { bookingRoutes } from './routes/bookings';
import { reviewRoutes } from './routes/reviews';
import { paymentRoutes } from './routes/payments';
import { stripeWebhookRoutes } from './routes/stripeWebhook';
import { stripeSandboxCheckoutRoutes } from './routes/stripeSandboxCheckout';
import { processStripeSandboxSettlements } from './background/stripeSandboxSettlement';
import { stripeStagingConfigured } from './services/stripeSandboxCheckout';
import { notificationRoutes } from './routes/notifications';
import { companionRoutes } from './routes/companions';
import { searchRoutes } from './routes/search';
import { referralRoutes } from './routes/referrals';
import { evidenceRoutes } from './routes/evidence';
import { interestRoutes } from './routes/interest';
import { coreQaBoundary } from './middleware/coreQa';
import { handleModerationQueue } from './background/moderation';
import { handleAnalyticsQueue } from './background/analytics';
import { handleNotificationQueue } from './background/notifications';
import { processSupportNotifications } from './background/supportNotifications';
import { guideEmailEnabled, recoverGuideLifecycleEmail } from './background/guideLifecycleEmail';

export interface Env {
  SUPPORT_NOTIFICATIONS_ENABLED?: string;
  CORE_GUIDE_EMAIL_ENABLED?: string;
  CORE_APPROVED_EXPERIENCES_ENABLED?: string;
  DB: D1Database;
  STORAGE: R2Bucket;
  CACHE: KVNamespace;
  SESSIONS: KVNamespace;
  MODERATION_QUEUE: Queue;
  ANALYTICS_QUEUE: Queue;
  NOTIFICATION_QUEUE: Queue;
  CHAT_ROOM: DurableObjectNamespace;
  NOTIFICATION_SERVICE: DurableObjectNamespace;
  JWT_SECRET: string;
  OMISE_SECRET_KEY?: string;
  OMISE_WEBHOOK_SECRET?: string;
  STRIPE_WEBHOOK_SIGNING_SECRET?: string;
  STRIPE_WEBHOOK_API_VERSION?: string;
  STRIPE_SANDBOX_API_KEY?: string;
  STRIPE_SANDBOX_ACCOUNT_ID?: string;
  STRIPE_SANDBOX_CHECKOUT_STARTS?: string;
  STRIPE_CHECKOUT_RETURN_ORIGIN?: string;
  PAYMENT_MODE?: string;
  PROMPTPAY_ENABLED?: string;
  PAYMENT_CONFIG_KV?: KVNamespace;
  PAYMENT_ADMIN_USER_IDS?: string;
  PAYMENT_PRODUCTION_POLICY_WRITES_ENABLED?: string;
  ENVIRONMENT: string;
  CORE_QA_MODE?: string;
  CORE_QA_EMAIL_RECIPIENT?: string;
  FRONTEND_URLS: string;
  PUBLIC_ASSET_BASE_URL?: string;
  EMAIL?: {
    send(message: {
      to: string | string[];
      from: string | { email: string; name?: string };
      replyTo?: string | { email: string; name?: string };
      subject: string;
      html?: string;
      text?: string;
    }): Promise<{ messageId?: string }>;
  };
  EMAIL_PROVIDER?: string;
  EMAIL_FROM?: string;
  EMAIL_FROM_NAME?: string;
  EMAIL_REPLY_TO?: string;
  MAILCHANNELS_API_KEY?: string;
  MAILCHANNELS_FROM_EMAIL?: string;
  MAILCHANNELS_FROM_NAME?: string;
  SENDGRID_API_KEY?: string;
  RESEND_API_KEY?: string;
  SENDGRID_FROM_EMAIL?: string;
  SENDGRID_FROM_NAME?: string;
  CF_ANALYTICS_API_TOKEN?: string;
  CF_ZONE_TAG?: string;
  GA_PROPERTY_ID?: string;
  GA_DATA_API_ACCESS_TOKEN?: string;
  UPTIMEROBOT_API_KEY?: string;
  SENTRY_AUTH_TOKEN?: string;
  SENTRY_ORG_SLUG?: string;
  SENTRY_PROJECT_ID?: string;
  SENTRY_API_BASE_URL?: string;
  POSTHOG_PERSONAL_API_KEY?: string;
  POSTHOG_PROJECT_ID?: string;
  POSTHOG_HOST?: string;
}

export interface Variables {
  user?: any;
  userId?: string;
  userType?: string;
  requestId?: string;
  supplierProfile?: any;
  customerProfile?: any;
  validatedJson?: any;
  validatedQuery?: any;
  validatedParam?: any;
  validatedHeaders?: any;
  uploadedFiles?: File[];
  sanitizedBody?: any;
  pagination?: { page: number; limit: number };
  webSocketService?: any;
}

const app = new Hono<{ Bindings: Env; Variables: Variables }>();

function buildAllowedOrigins(frontendUrls: string | undefined): string[] {
  return (frontendUrls || '')
    .split(',')
    .map(origin => origin.trim())
    .filter(Boolean);
}

// Global middleware — CORS (includes Idempotency-Key in allowed headers)
app.use('*', cors({
  origin: (origin, c) => {
    const allowedOrigins = buildAllowedOrigins(c.env.FRONTEND_URLS);
    const localhostPattern = /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/;
    if (allowedOrigins.includes(origin) || localhostPattern.test(origin) || origin?.startsWith('tirak://')) {
      return origin;
    }
    return null;
  },
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowHeaders: ['Content-Type', 'Authorization', 'Idempotency-Key'],
}));

// Core QA boundary — after CORS, before route mounts.
// In ENVIRONMENT=core-qa with CORE_QA_MODE=cohort, every API route
// requires JWT + active DB user + QA cohort membership.
// Bootstrap exceptions (auth, onboarding, evidence, interest) are exempt.
// In non-QA environments, this is a no-op.
app.use('/api/*', coreQaBoundary);

// Health check endpoint
app.get('/health', (c) => {
  return c.json({
    status: 'ok',
    environment: c.env.ENVIRONMENT,
    timestamp: new Date().toISOString()
  });
});

// Auth routes (no JWT required)
app.route('/api/auth', authRoutes);
app.route('/auth', passwordResetPageRoutes);

// Public routes (no authentication required)
app.route('/api/public', publicRoutes);
app.route('/api/supplier-onboarding', supplierOnboardingRoutes);
app.route('/api/support-requests', supportRequestRoutes);

// Interest route (public, separate from applications)
app.route('/api/interest', interestRoutes);

// Evidence routes (bearer statusToken auth, mounted under supplier-onboarding)
app.route('/api/supplier-onboarding', evidenceRoutes);

// Protected routes (JWT required)
app.route('/api/users', userRoutes);
app.route('/api/suppliers', supplierRoutes);
app.route('/api/customers', customerRoutes);
app.route('/api/uploads', uploadRoutes);
app.route('/api/chat', chatRoutes);

// Mobile app API routes
app.route('/api/bookings', bookingRoutes);
app.route('/api/reviews', reviewRoutes);
app.route('/api/payments/webhooks/stripe', stripeWebhookRoutes);
app.route('/api/payments/stripe-checkout', stripeSandboxCheckoutRoutes);
app.route('/api/payments', paymentRoutes);
app.route('/api/notifications', notificationRoutes);
app.route('/api/companions', companionRoutes);
app.route('/api/search', searchRoutes);
app.route('/api/referrals', referralRoutes);

// Admin routes (admin authentication required)
app.route('/api/admin', adminRoutes);

// 404 handler
app.notFound((c) => c.json({ error: 'Not Found' }, 404));

export default {
  fetch: app.fetch,
  async scheduled(_event: ScheduledController, env: Env, ctx: ExecutionContext): Promise<void> {
    if (stripeStagingConfigured(env)) {
      ctx.waitUntil(processStripeSandboxSettlements(env).catch(() => console.warn('Stripe sandbox inbox reconciliation unavailable')));
    }
    if (env.SUPPORT_NOTIFICATIONS_ENABLED === 'true') {
      ctx.waitUntil(processSupportNotifications(env));
    }
    if (guideEmailEnabled(env)) ctx.waitUntil(recoverGuideLifecycleEmail(env));
  },
  async queue(batch: MessageBatch<any>, env: Env): Promise<void> {
    const queueName = batch.queue;
    if (queueName.includes('moderation')) {
      return handleModerationQueue(batch, env);
    }
    if (queueName.includes('analytics')) {
      return handleAnalyticsQueue(batch, env);
    }
    if (queueName.includes('notification')) {
      return handleNotificationQueue(batch, env);
    }
    throw new Error(`Unhandled queue: ${queueName}`);
  },
};

// Export Durable Objects
export { ChatRoom } from './durable-objects/ChatRoom';
export { NotificationService } from './durable-objects/NotificationService';
