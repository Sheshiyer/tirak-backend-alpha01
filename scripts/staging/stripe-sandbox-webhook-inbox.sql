-- Apply only to the verified tirak-staging D1. Outside the shared migration directory.
CREATE TABLE IF NOT EXISTS stripe_sandbox_webhook_inbox (
  event_id TEXT PRIMARY KEY NOT NULL,
  event_type TEXT NOT NULL CHECK (event_type IN ('checkout.session.completed', 'checkout.session.expired')),
  checkout_session_id TEXT NOT NULL,
  event_created INTEGER NOT NULL,
  api_version TEXT NOT NULL,
  received_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;
