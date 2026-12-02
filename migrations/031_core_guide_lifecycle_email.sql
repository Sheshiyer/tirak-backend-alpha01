CREATE TABLE core_guide_email_events (
  application_id TEXT NOT NULL REFERENCES supplier_onboarding_applications(id) ON DELETE CASCADE,
  event TEXT NOT NULL CHECK (event IN ('application_pending', 'guide_verified')),
  status TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'processing', 'retry_due', 'provider_accepted', 'skipped', 'needs_review')),
  attempts INTEGER NOT NULL DEFAULT 0,
  first_attempt_at INTEGER,
  next_attempt_at INTEGER NOT NULL DEFAULT 0,
  lease_id TEXT,
  lease_until INTEGER,
  payload_digest TEXT,
  provider_request_id TEXT,
  PRIMARY KEY (application_id, event)
);

CREATE INDEX idx_core_guide_email_due ON core_guide_email_events (status, next_attempt_at);
CREATE INDEX idx_core_guide_email_approved_user
  ON supplier_onboarding_applications (approved_user_id)
  WHERE mode = 'tirak' AND status = 'approved';

CREATE TRIGGER core_guide_email_pending
AFTER INSERT ON supplier_onboarding_applications
WHEN NEW.mode = 'tirak' AND NEW.status = 'pending' AND NEW.status_token_hash IS NOT NULL
BEGIN
  INSERT INTO core_guide_email_events (application_id, event) VALUES (NEW.id, 'application_pending');
END;

CREATE TRIGGER core_guide_email_verified
AFTER UPDATE OF verification_status ON supplier_profiles
WHEN NEW.verification_status = 'verified' AND OLD.verification_status IS NOT 'verified'
BEGIN
  INSERT OR IGNORE INTO core_guide_email_events (application_id, event)
  SELECT id, 'guide_verified'
  FROM supplier_onboarding_applications
  WHERE mode = 'tirak' AND status = 'approved' AND approved_user_id = NEW.user_id;
END;
