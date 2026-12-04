-- GET /v1/status seeks live claims for one user and reads assistant IDs from the index.
CREATE INDEX IF NOT EXISTS claims_live_user_expiry_assistant
    ON claims (user_id, expires_at, assistant_id)
    WHERE status = 'active';
