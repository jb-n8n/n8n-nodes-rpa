-- RPA Control schema, part 1: machines, enrollment tokens, client keys, the leader lease, settings, the audit outbox
-- and console sessions. Applied by src/db.mjs inside one transaction: no BEGIN or COMMIT in this file, and never
-- edit it after release (the runner refuses to start on a changed file); add the next numbered file instead.
--
-- Database role. The service needs one role with its own database and nothing else. Minimum setup, run by an
-- administrator once (PostgreSQL 13 or later; no extension is needed):
--   CREATE ROLE rpa_control LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION;
--   CREATE DATABASE rpa_control OWNER rpa_control;
--   REVOKE ALL ON DATABASE rpa_control FROM PUBLIC;
--   -- on PostgreSQL 14 and earlier, also, connected to rpa_control: GRANT CREATE ON SCHEMA public TO rpa_control;
-- The role owns what it creates in its database (tables, indexes), may run SELECT, INSERT, UPDATE, DELETE and
-- SELECT ... FOR UPDATE on them, and needs no right on any other database, schema or role, including the one n8n uses.
--
-- Conventions. Every secret column (hash) holds the SHA-256 of 32 random bytes as 64 lowercase hex characters, and a
-- CHECK refuses anything else, so a plain secret can never be stored by mistake. Times are timestamptz.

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
  CONSTRAINT tokens_expiry_window CHECK (expires_at > created_at AND expires_at <= created_at + interval '7 days'),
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
  CONSTRAINT machines_public_key_valid CHECK (char_length(public_key) BETWEEN 1 AND 4096),
  CONSTRAINT machines_status_valid CHECK (status IN ('pending', 'active', 'revoked', 'released'))
);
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

CREATE TABLE settings (
  key         text PRIMARY KEY,
  value       jsonb NOT NULL,
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text,
  CONSTRAINT settings_key_valid CHECK (char_length(key) BETWEEN 1 AND 128)
);

-- Audit events wait here until delivered (retried for 7 days). seq is the delivery order; (source, source_seq) is the
-- sequence number each source stamps on its events, so a repeated post of the same event is stored once.
CREATE TABLE audit_outbox (
  seq              bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  source           text NOT NULL,
  source_seq       bigint NOT NULL,
  event            jsonb NOT NULL,
  attempts         integer NOT NULL DEFAULT 0,
  created_at       timestamptz NOT NULL DEFAULT now(),
  next_attempt_at  timestamptz NOT NULL DEFAULT now(),
  delivered_at     timestamptz,
  last_error       text,
  CONSTRAINT audit_outbox_source_valid CHECK (char_length(source) BETWEEN 1 AND 256),
  CONSTRAINT audit_outbox_source_seq_nonnegative CHECK (source_seq >= 0),
  CONSTRAINT audit_outbox_source_seq_unique UNIQUE (source, source_seq),
  CONSTRAINT audit_outbox_event_object CHECK (jsonb_typeof(event) = 'object'),
  CONSTRAINT audit_outbox_attempts_nonnegative CHECK (attempts >= 0)
);
-- The delivery loop reads undelivered events in order; retention deletes by age.
CREATE INDEX audit_outbox_pending_idx ON audit_outbox (next_attempt_at, seq) WHERE delivered_at IS NULL;
CREATE INDEX audit_outbox_created_at_idx ON audit_outbox (created_at);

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
  CONSTRAINT sessions_expiry_after_creation CHECK (expires_at > created_at)
);
CREATE INDEX sessions_expires_at_idx ON sessions (expires_at);
CREATE INDEX sessions_subject_idx ON sessions (subject);
