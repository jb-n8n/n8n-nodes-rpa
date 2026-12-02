-- RPA Control schema, part 1: machines, enrollment tokens, client keys, the leader lease, settings, the audit outbox
-- and console sessions. Applied by src/db.mjs inside one transaction: no BEGIN, COMMIT or session SET in this file,
-- and never edit it after release (the runner refuses to start on a changed file); add the next numbered file instead.
-- Each migration must keep the previous release's code working (add first, remove one release later): there are no
-- down migrations, and an older build runs on a newer schema only when the operator turns the newer-schema switch on.
--
-- Database roles (PostgreSQL 13 or later; no extension is needed; tested on PostgreSQL 16 and 17). The service needs
-- a database of its own and no right on anything else, including the database n8n uses. Production uses two roles:
--   an owner role, which runs the migrations and owns the tables, the indexes and the triggers below;
--   a runtime role, which the service uses to run: SELECT, INSERT, UPDATE and DELETE on the tables, and nothing else
--   (the runner takes write rights on schema_migrations and its lock table away from every role but the owner).
-- A compromised service then cannot drop or alter the triggers that protect the leader row and the audit outbox.
-- A lab may use one role for both. Minimum setup, run by an administrator once:
--   CREATE ROLE rpa_control_owner LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
--   CREATE ROLE rpa_control_app   LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
--   CREATE DATABASE rpa_control OWNER rpa_control_owner;
--   REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
--   GRANT CONNECT ON DATABASE rpa_control TO rpa_control_app;
--   -- connected to rpa_control:
--   ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT USAGE ON SCHEMAS TO rpa_control_app;
--   ALTER DEFAULT PRIVILEGES FOR ROLE rpa_control_owner GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO rpa_control_app;
--   -- on PostgreSQL 14 and earlier also: GRANT CREATE ON SCHEMA public TO rpa_control_owner; GRANT USAGE ON SCHEMA public TO rpa_control_app;
--
-- Secrets. A secret is 32 random bytes as base64url behind a type prefix (rpa_et_ enrollment token, rpa_ck_ client
-- key, rpa_ak_ admin key, rpa_cs_ console session, rpa_ch_ channel). Every column named hash (and sessions.id_hash)
-- holds the SHA-256 of the whole string as 64 lowercase hex characters. A secret is never 64 hex characters, so the
-- CHECK on those columns also refuses a plaintext secret written by mistake. Times are timestamptz.

CREATE TABLE tokens (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hash        text NOT NULL,
  pool        text NOT NULL,
  uses_left   integer NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  created_by  text NOT NULL,
  CONSTRAINT tokens_hash_sha256 CHECK (hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT tokens_hash_unique UNIQUE (hash),
  CONSTRAINT tokens_pool_valid CHECK (char_length(pool) BETWEEN 1 AND 128),
  CONSTRAINT tokens_uses_left_range CHECK (uses_left >= 0 AND uses_left <= 500),
  -- 168 hours, not 7 days: a day is time-zone dependent across a daylight-saving change.
  CONSTRAINT tokens_expiry_window CHECK (expires_at > created_at AND expires_at <= created_at + interval '168 hours'),
  CONSTRAINT tokens_created_by_valid CHECK (char_length(created_by) BETWEEN 1 AND 256)
);
CREATE INDEX tokens_expires_at_idx ON tokens (expires_at);

CREATE TABLE machines (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name               text NOT NULL,
  pool               text NOT NULL,
  public_key         text NOT NULL,
  status             text NOT NULL,
  version            text,
  enrolled_at        timestamptz NOT NULL DEFAULT now(),
  last_seen          timestamptz,
  enrolled_by_token  uuid REFERENCES tokens (id) ON DELETE SET NULL,
  CONSTRAINT machines_name_unique UNIQUE (name),
  CONSTRAINT machines_name_valid CHECK (char_length(name) BETWEEN 1 AND 128),
  CONSTRAINT machines_pool_valid CHECK (char_length(pool) BETWEEN 1 AND 128),
  -- A btree entry fails above about 2700 bytes (error 54000), so the CHECK stays well below it.
  CONSTRAINT machines_public_key_valid CHECK (char_length(public_key) BETWEEN 1 AND 1024),
  CONSTRAINT machines_version_valid CHECK (version IS NULL OR char_length(version) <= 64),
  CONSTRAINT machines_status_valid CHECK (status IN ('pending', 'active', 'revoked', 'released'))
);
-- Heartbeats update last_seen often: leave room on the page for heap-only updates.
ALTER TABLE machines SET (fillfactor = 85);
-- Picking a free machine in a pool, and spotting two machines that enrolled the same key (machine.duplicate).
CREATE INDEX machines_pool_status_idx ON machines (pool, status);
CREATE INDEX machines_public_key_idx ON machines (public_key);
CREATE INDEX machines_enrolled_by_token_idx ON machines (enrolled_by_token) WHERE enrolled_by_token IS NOT NULL;

CREATE TABLE client_keys (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hash        text NOT NULL,
  name        text NOT NULL,
  pools       text[] NOT NULL DEFAULT '{}',
  queues      text[] NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz,
  revoked_at  timestamptz,
  created_by  text NOT NULL,
  CONSTRAINT client_keys_hash_sha256 CHECK (hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT client_keys_hash_unique UNIQUE (hash),
  CONSTRAINT client_keys_name_valid CHECK (char_length(name) BETWEEN 1 AND 128),
  CONSTRAINT client_keys_pools_no_null CHECK (array_position(pools, NULL) IS NULL),
  CONSTRAINT client_keys_queues_no_null CHECK (array_position(queues, NULL) IS NULL),
  CONSTRAINT client_keys_expiry_after_creation CHECK (expires_at IS NULL OR expires_at > created_at),
  CONSTRAINT client_keys_revoked_after_creation CHECK (revoked_at IS NULL OR revoked_at >= created_at),
  CONSTRAINT client_keys_created_by_valid CHECK (char_length(created_by) BETWEEN 1 AND 256)
);

-- Leadership is one lease row (never a session lock, so it works through a pooler and survives a vanished host).
-- A replica takes it when renewed_at is older than the lease; taking it raises epoch, and every write the leader
-- makes names its epoch and fails if the epoch has moved. holder is null while the lease is given up.
CREATE TABLE leader (
  id          boolean PRIMARY KEY DEFAULT true,
  epoch       bigint NOT NULL DEFAULT 0,
  holder      text,
  renewed_at  timestamptz NOT NULL DEFAULT to_timestamp(0),
  CONSTRAINT leader_single_row CHECK (id),
  CONSTRAINT leader_epoch_nonnegative CHECK (epoch >= 0),
  CONSTRAINT leader_holder_valid CHECK (holder IS NULL OR char_length(holder) BETWEEN 1 AND 256)
);
INSERT INTO leader (id, epoch, holder) VALUES (true, 0, NULL);

-- The epoch never goes down and the row is never deleted: either would let a stale leader write again.
CREATE FUNCTION leader_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'the leader row cannot be deleted' USING ERRCODE = 'restrict_violation';
  END IF;
  IF NEW.epoch < OLD.epoch THEN
    RAISE EXCEPTION 'the leader epoch cannot go down (% to %)', OLD.epoch, NEW.epoch USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER leader_guard_update BEFORE UPDATE ON leader FOR EACH ROW EXECUTE FUNCTION leader_guard();
CREATE TRIGGER leader_guard_delete BEFORE DELETE ON leader FOR EACH ROW EXECUTE FUNCTION leader_guard();

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text,
  CONSTRAINT settings_key_valid CHECK (char_length(key) BETWEEN 1 AND 128),
  CONSTRAINT settings_value_size CHECK (octet_length(value::text) <= 65536)
);

-- Audit events wait here until delivered (retried for 7 days, then given up, never silently deleted).
-- seq is an insertion id, not a delivery order: identity values are handed out before commit, so a lower seq can
-- become visible after a higher one. Delivery selects the undelivered rows (delivered_at IS NULL AND abandoned_at IS
-- NULL AND next_attempt_at <= now()) and never "seq greater than the last one sent".
-- source is set by the service from the authenticated key, never from the request body. source_instance is a random
-- UUID per poster process start, so a restarted poster whose counter begins again at 1 is not dropped as a duplicate;
-- (source, source_instance, source_seq) makes a repeated post of the same event store once.
CREATE TABLE audit_outbox (
  seq              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source           text NOT NULL,
  source_instance  uuid NOT NULL,
  source_seq       bigint NOT NULL,
  event            jsonb NOT NULL,
  attempts         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  abandoned_at     timestamptz,
  last_error       text,
  CONSTRAINT audit_outbox_source_valid CHECK (char_length(source) BETWEEN 1 AND 256),
  CONSTRAINT audit_outbox_source_seq_nonnegative CHECK (source_seq >= 0),
  CONSTRAINT audit_outbox_source_unique UNIQUE (source, source_instance, source_seq),
  CONSTRAINT audit_outbox_event_object CHECK (jsonb_typeof(event) = 'object'),
  CONSTRAINT audit_outbox_event_size CHECK (octet_length(event::text) <= 65536),
  CONSTRAINT audit_outbox_attempts_nonnegative CHECK (attempts >= 0),
  CONSTRAINT audit_outbox_last_error_size CHECK (last_error IS NULL OR char_length(last_error) <= 2048),
  CONSTRAINT audit_outbox_one_outcome CHECK (delivered_at IS NULL OR abandoned_at IS NULL)
);
CREATE INDEX audit_outbox_pending_idx ON audit_outbox (next_attempt_at, seq) WHERE delivered_at IS NULL AND abandoned_at IS NULL;
CREATE INDEX audit_outbox_finished_idx ON audit_outbox (created_at) WHERE delivered_at IS NOT NULL OR abandoned_at IS NOT NULL;

-- An event is a record: only its delivery bookkeeping changes, and only a finished row can be deleted.
CREATE FUNCTION audit_outbox_guard() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    IF OLD.delivered_at IS NULL AND OLD.abandoned_at IS NULL THEN
      RAISE EXCEPTION 'an undelivered audit event cannot be deleted' USING ERRCODE = 'restrict_violation';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.seq IS DISTINCT FROM OLD.seq
     OR NEW.source IS DISTINCT FROM OLD.source
     OR NEW.source_instance IS DISTINCT FROM OLD.source_instance
     OR NEW.source_seq IS DISTINCT FROM OLD.source_seq
     OR NEW.event IS DISTINCT FROM OLD.event
     OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
    RAISE EXCEPTION 'an audit event cannot be changed' USING ERRCODE = 'restrict_violation';
  END IF;
  RETURN NEW;
END
$$;
CREATE TRIGGER audit_outbox_guard_update BEFORE UPDATE ON audit_outbox FOR EACH ROW EXECUTE FUNCTION audit_outbox_guard();
CREATE TRIGGER audit_outbox_guard_delete BEFORE DELETE ON audit_outbox FOR EACH ROW EXECUTE FUNCTION audit_outbox_guard();

-- Console sessions. id_hash is the SHA-256 of the session secret; the secret is only in the browser's cookie.
CREATE TABLE sessions (
  id_hash     text PRIMARY KEY,
  subject     text NOT NULL,
  claims      jsonb NOT NULL DEFAULT '{}',
  created_at  timestamptz NOT NULL DEFAULT now(),
  expires_at  timestamptz NOT NULL,
  last_seen   timestamptz,
  CONSTRAINT sessions_id_hash_sha256 CHECK (id_hash ~ '^[0-9a-f]{64}$'),
  CONSTRAINT sessions_subject_valid CHECK (char_length(subject) BETWEEN 1 AND 512),
  CONSTRAINT sessions_claims_object CHECK (jsonb_typeof(claims) = 'object'),
  CONSTRAINT sessions_claims_size CHECK (octet_length(claims::text) <= 16384),
  CONSTRAINT sessions_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
CREATE INDEX sessions_subject_idx ON sessions (subject);
