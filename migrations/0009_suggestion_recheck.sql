-- The scout rechecks postings still waiting in the inbox (server/scout/stale.ts): when it last
-- looked, and when it found the posting taken down. A taken-down posting goes to `skipped`;
-- gone_at keeps it apart from postings skipped by triage, so a repost of the same role under a
-- new id is suggested again instead of being treated as already seen.
ALTER TABLE suggestions ADD COLUMN checked_at TEXT;
ALTER TABLE suggestions ADD COLUMN gone_at TEXT;
