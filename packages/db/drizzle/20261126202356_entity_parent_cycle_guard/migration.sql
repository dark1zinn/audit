-- A `parent_id` change that would make an entity its own ancestor is refused, and re-pathing a
-- subtree stops at a node it has already visited. Before, a cycle (two concurrent reparents that
-- each passed the application's check) made the recursive refresh run without end.
CREATE OR REPLACE FUNCTION "entities_access_path_refresh"(root_id uuid) RETURNS void LANGUAGE sql AS $$
  WITH RECURSIVE tree AS (
    SELECT r.id,
      CASE WHEN r.restricted OR r.type IN ('project', 'board', 'channel', 'calendar', 'space') OR r.parent_id IS NULL
        THEN ARRAY[r.id]
        ELSE ARRAY[r.id] || coalesce((SELECT p.access_path FROM entities p WHERE p.id = r.parent_id), '{}')
      END AS path
    FROM entities r WHERE r.id = root_id
    UNION ALL
    SELECT c.id,
      CASE WHEN c.restricted OR c.type IN ('project', 'board', 'channel', 'calendar', 'space')
        THEN ARRAY[c.id]
        ELSE ARRAY[c.id] || t.path
      END
    FROM tree t JOIN entities c ON c.parent_id = t.id
  ) CYCLE id SET is_cycle USING visited
  UPDATE entities e SET access_path = tree.path FROM tree WHERE e.id = tree.id AND NOT tree.is_cycle;
$$;--> statement-breakpoint
CREATE OR REPLACE FUNCTION "entities_access_path_on_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.parent_id IS DISTINCT FROM OLD.parent_id AND NEW.parent_id IS NOT NULL AND EXISTS (
    WITH RECURSIVE up AS (
      SELECT a.id, a.parent_id FROM entities a WHERE a.id = NEW.parent_id
      UNION ALL
      SELECT p.id, p.parent_id FROM up JOIN entities p ON p.id = up.parent_id
    ) CYCLE id SET is_cycle USING visited
    SELECT 1 FROM up WHERE up.id = NEW.id
  ) THEN
    RAISE EXCEPTION 'entity % cannot be its own ancestor', NEW.id
      USING ERRCODE = 'check_violation', CONSTRAINT = 'entities_parent_acyclic';
  END IF;
  PERFORM entities_access_path_refresh(NEW.id);
  RETURN NULL;
END
$$;
