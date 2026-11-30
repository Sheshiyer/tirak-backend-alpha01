-- Apply only to tirak-staging after the staging webhook inbox has been applied.
CREATE TABLE IF NOT EXISTS stripe_sandbox_checkout_fixtures (
  id TEXT PRIMARY KEY NOT NULL,
  traveler_id TEXT NOT NULL REFERENCES users(id),
  guide_id TEXT NOT NULL REFERENCES users(id),
  service_id TEXT NOT NULL REFERENCES supplier_services(id),
  scheduled_at TEXT NOT NULL,
  duration_minutes INTEGER NOT NULL CHECK (duration_minutes > 0),
  amount_satang INTEGER NOT NULL CHECK (amount_satang BETWEEN 1 AND 200000),
  UNIQUE (traveler_id, guide_id, service_id, scheduled_at)
) STRICT;

CREATE TABLE IF NOT EXISTS stripe_sandbox_checkout_attempts (
  id TEXT PRIMARY KEY NOT NULL,
  fixture_id TEXT NOT NULL UNIQUE REFERENCES stripe_sandbox_checkout_fixtures(id),
  booking_id TEXT NOT NULL UNIQUE REFERENCES bookings(id),
  amount_satang INTEGER NOT NULL CHECK (amount_satang BETWEEN 1 AND 200000),
  stripe_account_id TEXT NOT NULL,
  session_id TEXT UNIQUE,
  checkout_url TEXT,
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'creating' CHECK (status IN ('creating', 'open', 'expired', 'settled')),
  CHECK (status = 'creating' OR session_id IS NOT NULL)
) STRICT;

CREATE TABLE IF NOT EXISTS stripe_sandbox_settlements (
  booking_id TEXT PRIMARY KEY NOT NULL REFERENCES bookings(id),
  attempt_id TEXT NOT NULL UNIQUE REFERENCES stripe_sandbox_checkout_attempts(id),
  stripe_account_id TEXT NOT NULL,
  session_id TEXT NOT NULL UNIQUE,
  payment_intent_id TEXT NOT NULL UNIQUE,
  amount_satang INTEGER NOT NULL CHECK (amount_satang BETWEEN 1 AND 200000),
  currency TEXT NOT NULL CHECK (currency = 'THB'),
  event_id TEXT NOT NULL UNIQUE REFERENCES stripe_sandbox_webhook_inbox(event_id),
  settled_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS stripe_sandbox_settlement_outbox (
  booking_id TEXT PRIMARY KEY NOT NULL REFERENCES stripe_sandbox_settlements(booking_id),
  event_id TEXT NOT NULL UNIQUE REFERENCES stripe_sandbox_webhook_inbox(event_id),
  created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TABLE IF NOT EXISTS stripe_sandbox_applied_expiry (
  event_id TEXT PRIMARY KEY NOT NULL REFERENCES stripe_sandbox_webhook_inbox(event_id),
  attempt_id TEXT NOT NULL REFERENCES stripe_sandbox_checkout_attempts(id),
  applied_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
) STRICT;

CREATE TRIGGER IF NOT EXISTS stripe_sandbox_block_parallel_omise
BEFORE INSERT ON payment_attempts
WHEN EXISTS (SELECT 1 FROM stripe_sandbox_checkout_attempts WHERE booking_id = NEW.booking_id)
BEGIN
  SELECT RAISE(ABORT, 'Stripe sandbox attempt already owns this booking');
END;

CREATE TRIGGER IF NOT EXISTS stripe_sandbox_block_cancellation
BEFORE UPDATE OF status ON bookings
WHEN NEW.status = 'cancelled' AND OLD.status <> NEW.status AND EXISTS (
  SELECT 1 FROM stripe_sandbox_checkout_attempts WHERE booking_id = OLD.id AND status <> 'expired'
)
BEGIN
  SELECT RAISE(ABORT, 'Stripe sandbox outcome requires reconciliation');
END;

CREATE TRIGGER IF NOT EXISTS stripe_sandbox_settlement_projection
AFTER INSERT ON stripe_sandbox_settlements
BEGIN
  UPDATE stripe_sandbox_checkout_attempts SET status = 'settled', checkout_url = NULL WHERE id = NEW.attempt_id;
  UPDATE bookings SET payment_status = 'completed', updated_at = CURRENT_TIMESTAMP WHERE id = NEW.booking_id;
  INSERT INTO stripe_sandbox_settlement_outbox (booking_id, event_id) VALUES (NEW.booking_id, NEW.event_id);
END;
