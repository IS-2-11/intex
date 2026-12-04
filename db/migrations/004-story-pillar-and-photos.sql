-- Story editor changes (12-04 walkthrough). Safe to run again, and safe BEFORE the new code is live:
--   1. A story is shown under a PILLAR (education / basic needs / jobs), not a program. New column
--      story.pillar_id, filled from each existing story's program; program_id becomes optional.
--      The code running before this deploy still fills program_id, so nothing breaks in between.
--   2. story_photo: photos picked from approved field reports for a story (more than one allowed).
--      The public page shows a picked photo only if photo_publishable allows it (consent checked).
BEGIN;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'srac_owner') THEN
    PERFORM set_config('role', 'srac_owner', true);
  END IF;
END
$$;
ALTER TABLE story ADD COLUMN IF NOT EXISTS pillar_id integer REFERENCES pillar (pillar_id);
UPDATE story s SET pillar_id = pr.pillar_id FROM program pr WHERE pr.program_id = s.program_id AND s.pillar_id IS NULL;
ALTER TABLE story ALTER COLUMN program_id DROP NOT NULL;
CREATE INDEX IF NOT EXISTS story_pillar_idx ON story (pillar_id);
CREATE TABLE IF NOT EXISTS story_photo (
  story_id integer NOT NULL REFERENCES story (story_id) ON DELETE CASCADE,
  photo_id integer NOT NULL REFERENCES photo (photo_id) ON DELETE CASCADE,
  PRIMARY KEY (story_id, photo_id)
);
CREATE INDEX IF NOT EXISTS story_photo_photo_idx ON story_photo (photo_id);
COMMIT;
