-- Restores broader historical access. Separate from all application rollbacks.
-- Only use in isolation or with explicit authorization to expand audit access.
alter policy poker_read_audit on public.poker_audit
  to authenticated using ((select poker_private.poker_is_organizer()));
