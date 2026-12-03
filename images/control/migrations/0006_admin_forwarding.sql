-- RPA Control schema, part 6: what a replica that does not lead needs to pass admin requests on to the one that leads.
-- Same rules as 0001 (one transaction, never edited).
--
-- leader.admin_address is where the leader's admin listener can be reached by the other replica: an IP address and a
-- port ("10.1.2.3:8081", "[fd00::3]:8081"). The leader writes it with the lease (when it takes the lease and at every
-- renewal) and clears it when it gives the lease up; NULL when its admin listener cannot be reached from another host
-- (it listens on the loopback only) or before a leader of this release has written it. The other replica reads it to
-- pass admin requests on; NULL means it cannot, and it answers 503 not_leader as before.
--
-- forward_key holds one key, made once by a leader: the replicas encrypt and authenticate the admin requests they pass
-- on, and the answers, under keys derived from it, so neither crosses the network in the clear and only a replica can
-- make or read one. It gives no other authority: the request still carries the caller's own credentials, which the
-- leader checks as for a direct request. The key is read only by the service; it is never logged, sent or shown.
-- The previous release's code does not read or write either.

ALTER TABLE leader ADD COLUMN admin_address text;
ALTER TABLE leader ADD CONSTRAINT leader_admin_address_valid
  CHECK (admin_address IS NULL OR char_length(admin_address) BETWEEN 3 AND 64);

CREATE TABLE forward_key (
  id          boolean PRIMARY KEY DEFAULT true,
  key         bytea NOT NULL,
  created_at  timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT forward_key_single_row CHECK (id),
  CONSTRAINT forward_key_length CHECK (octet_length(key) = 32)
);
REVOKE ALL ON forward_key FROM PUBLIC;
