ALTER TABLE channels
  ADD COLUMN crypto_suite TEXT NOT NULL DEFAULT 'RSA-OAEP-256'
    CHECK (crypto_suite IN ('RSA-OAEP-256', 'MLKEM768-X25519')),
  ADD COLUMN receiver_pub_raw TEXT,
  DROP CONSTRAINT channels_check1,
  ADD CONSTRAINT channels_receiver_identity CHECK (
    (state = 'waiting' AND receiver_pub_jwk IS NULL AND receiver_pub_raw IS NULL
      AND receiver_pub_fpr IS NULL AND locked_at IS NULL)
    OR
    (state IN ('locked', 'delivered') AND receiver_pub_fpr IS NOT NULL AND locked_at IS NOT NULL AND (
      (crypto_suite = 'RSA-OAEP-256' AND receiver_pub_jwk IS NOT NULL
        AND jsonb_typeof(receiver_pub_jwk) = 'object' AND receiver_pub_raw IS NULL)
      OR
      (crypto_suite = 'MLKEM768-X25519' AND receiver_pub_jwk IS NULL
        AND receiver_pub_raw IS NOT NULL AND length(receiver_pub_raw) = 1622
        AND receiver_pub_raw ~ '^[a-zA-Z0-9_-]+[AQgw]$')
    ))
  );

CREATE FUNCTION prevent_channel_suite_change() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.crypto_suite IS DISTINCT FROM OLD.crypto_suite THEN
    RAISE EXCEPTION 'channel crypto suite is immutable' USING ERRCODE = '23000';
  END IF;
  RETURN NEW;
END;
$$;

CREATE TRIGGER channels_prevent_suite_change BEFORE UPDATE OF crypto_suite ON channels
FOR EACH ROW EXECUTE FUNCTION prevent_channel_suite_change();
