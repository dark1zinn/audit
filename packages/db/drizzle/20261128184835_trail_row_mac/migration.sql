-- Authenticated trail rows. Until now a row was authenticated only when trail_chain() chained it, so
-- a row inserted directly (by anyone with INSERT on trail_events) was chained as genuine. Now the app
-- writes each row with row_mac, an HMAC of its content under the trail key, in the statement that
-- inserts it; trail_chain() chains only rows whose row_mac verifies, and the verifier checks it again.
-- Rows that exist now predate row MACs: they keep verifying through the chain alone.
ALTER TABLE "trail_events" ADD COLUMN "row_mac" text;--> statement-breakpoint
ALTER TABLE "trail_key" ADD COLUMN "row_mac_from" bigint;--> statement-breakpoint
-- The first seq that must carry a row MAC: every later insert gets a larger seq from the identity.
UPDATE "trail_key" SET "row_mac_from" = (SELECT coalesce(max(seq), 0) + 1 FROM trail_events);--> statement-breakpoint
ALTER TABLE "trail_key" ALTER COLUMN "row_mac_from" SET NOT NULL;--> statement-breakpoint
-- An insert can no longer choose its seq (which decides chain order and the legacy range).
ALTER TABLE "trail_events" ALTER COLUMN "seq" SET GENERATED ALWAYS;--> statement-breakpoint
-- The row MAC covers the content the app writes; seq and the chain fields are assigned later.
CREATE FUNCTION trail_row_mac(
  entry_id uuid,
  entry_at timestamptz,
  entry_actor_type text,
  entry_actor_id uuid,
  entry_on_behalf_of uuid,
  entry_action text,
  entry_entity_id uuid,
  entry_entity_type text,
  entry_project_id uuid,
  entry_diff jsonb,
  entry_meta jsonb,
  key text
) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT encode(hmac(convert_to(concat_ws(
    '|',
    'row',
    entry_id::text,
    to_char(entry_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"'),
    entry_actor_type,
    coalesce(entry_actor_id::text, ''),
    coalesce(entry_on_behalf_of::text, ''),
    entry_action,
    coalesce(entry_entity_id::text, ''),
    coalesce(entry_entity_type, ''),
    coalesce(entry_project_id::text, ''),
    coalesce(entry_diff::text, ''),
    entry_meta::text
  ), 'UTF8'), convert_to(key, 'UTF8'), 'sha256'), 'hex')
$$;--> statement-breakpoint
CREATE FUNCTION trail_row_mac(t trail_events, key text) RETURNS text
LANGUAGE sql IMMUTABLE AS $$
  SELECT trail_row_mac(t.id, t.at, t.actor_type, t.actor_id, t.on_behalf_of, t.action, t.entity_id,
    t.entity_type, t.project_id, t.diff, t.meta, key)
$$;--> statement-breakpoint
-- Rows enter unchained, and never below the row-MAC range: a seq from before it would make the row
-- count as one that predates row MACs. (Data loaded by pg_restore arrives before its triggers.)
CREATE FUNCTION trail_events_insert_guard() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.chain_pos IS NOT NULL OR NEW.prev_hash IS NOT NULL OR NEW.hash IS NOT NULL THEN
    RAISE EXCEPTION 'trail entries are inserted unchained' USING ERRCODE = 'insufficient_privilege';
  END IF;
  IF NEW.seq < (SELECT row_mac_from FROM trail_key WHERE id = 1) THEN
    RAISE EXCEPTION 'trail entry seq % predates row MACs', NEW.seq USING ERRCODE = 'insufficient_privilege';
  END IF;
  RETURN NEW;
END
$$;--> statement-breakpoint
CREATE TRIGGER trail_events_insert_guard
  BEFORE INSERT ON trail_events
  FOR EACH ROW EXECUTE FUNCTION trail_events_insert_guard();--> statement-breakpoint
-- Chains pending entries in commit order, as before, with two checks. The key must be the one the
-- chain is keyed with: the newest keyed entry must verify under it, so the app login cannot drive the
-- chain with a key of its own. And an entry is chained only when it predates row MACs or its row MAC
-- verifies under the key; any other entry stays pending for good, where verification reports it.
CREATE OR REPLACE FUNCTION trail_chain(key text, batch integer) RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public AS $$
DECLARE
  pending trail_events%ROWTYPE;
  head trail_events%ROWTYPE;
  legacy bigint;
  mac_from bigint;
  position bigint;
  previous text;
  chained integer := 0;
BEGIN
  IF coalesce(key, '') = '' THEN
    RAISE EXCEPTION 'trail key is required' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  IF batch IS NULL OR batch < 1 THEN
    RAISE EXCEPTION 'trail chain batch must be positive' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  PERFORM pg_advisory_xact_lock(hashtext('audit:trail_chain'));
  SELECT legacy_through, row_mac_from INTO legacy, mac_from FROM trail_key WHERE id = 1;
  SELECT * INTO head FROM trail_events
    WHERE chain_pos IS NOT NULL ORDER BY chain_pos DESC LIMIT 1;
  IF head.chain_pos IS NOT NULL AND head.chain_pos > legacy
    AND head.hash IS DISTINCT FROM trail_event_mac(head, key)
  THEN
    RAISE EXCEPTION 'trail key does not match the chain' USING ERRCODE = 'invalid_parameter_value';
  END IF;
  position := coalesce(head.chain_pos, 0);
  previous := head.hash;
  FOR pending IN SELECT * FROM trail_events t
    WHERE t.chain_pos IS NULL AND (t.seq < mac_from OR t.row_mac = trail_row_mac(t, key))
    ORDER BY t.seq LIMIT batch
  LOOP
    position := position + 1;
    pending.chain_pos := position;
    pending.prev_hash := previous;
    pending.hash := trail_event_mac(pending, key);
    UPDATE trail_events
      SET chain_pos = pending.chain_pos, prev_hash = pending.prev_hash, hash = pending.hash
      WHERE id = pending.id;
    previous := pending.hash;
    chained := chained + 1;
  END LOOP;
  RETURN chained;
END
$$;
