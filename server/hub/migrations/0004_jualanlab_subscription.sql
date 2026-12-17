-- JualanLab becomes a subscription (RM99/year or RM29.70/quarter), paid by bank transfer straight to Mamu and
-- granted by hand in admin; no more combo, early bird or second-app price for it. UntungLab is unchanged.
-- entitlements has a child index only, so it is rebuilt to add expiry/reminder columns and widen the source check.
CREATE TABLE entitlements_new (
  id           TEXT PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES accounts (id),
  product      TEXT NOT NULL CHECK (product IN ('untunglab', 'jualanlab')),
  source       TEXT NOT NULL CHECK (source IN ('purchase', 'untunglab_licence', 'subscription')),
  order_id     TEXT,
  ul_code      TEXT,                      -- the UntungLab licence code behind an untunglab entitlement
  created_at   TEXT NOT NULL,
  revoked_at   TEXT,
  expires_at   TEXT,                      -- NULL = for life (one-time buyers, early-access buyers, comp accounts).
                                           -- Set = paid-through date for a jualanlab subscription.
  reminded_for TEXT                       -- the expires_at value a "renew soon" email was last sent for (dedupe).
);
INSERT INTO entitlements_new (id, account_id, product, source, order_id, ul_code, created_at, revoked_at)
  SELECT id, account_id, product, source, order_id, ul_code, created_at, revoked_at FROM entitlements;
DROP TABLE entitlements;
ALTER TABLE entitlements_new RENAME TO entitlements;
CREATE UNIQUE INDEX entitlements_one ON entitlements (account_id, product) WHERE revoked_at IS NULL;

-- A seller's claim to have paid by bank transfer; Mamu approves or rejects it in admin (approving extends the
-- jualanlab entitlement's expires_at and emails a receipt the same way a ToyyibPay purchase does).
CREATE TABLE renewal_claims (
  id           TEXT PRIMARY KEY,
  account_id   TEXT NOT NULL REFERENCES accounts (id),
  period       TEXT NOT NULL CHECK (period IN ('year', 'quarter')),
  amount_sen   INTEGER NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  created_at   TEXT NOT NULL,
  resolved_at  TEXT
);
CREATE INDEX renewal_claims_account ON renewal_claims (account_id, created_at);
CREATE INDEX renewal_claims_status ON renewal_claims (status, created_at);
