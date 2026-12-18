-- Match the full snapshot. Writes still go through the existing command functions.
alter policy poker_read_audit on public.poker_audit
  to authenticated using ((select poker_private.poker_is_owner()));
