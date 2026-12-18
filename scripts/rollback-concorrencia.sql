-- Run in the test database first. Roll back the associated frontend together.
-- No row, operation or audit record is removed. Older commands ignore the
-- additional JSON keys. Reapplying the migration requires a new migration ID
-- if the hosted migration ledger still marks the forward version as applied.
do $rollback$
declare
  source text := pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure);
  check_start integer := strpos(source,'-- concurrency-v1-start');
  check_end integer := strpos(source,'-- concurrency-v1-end');
  moved constant text := '/* audit-v2: captured before revisions */';
  old_check constant text := $old$if (command->'expectedRevision' is null or (command->>'expectedRevision')::bigint is distinct from (s->>'revision')::bigint) and action not in ('count','final') and not (action='round' and not exists(select 1 from jsonb_array_elements(s->'rounds') item where item->>'id'=p->>'id')) then raise exception 'A sessão mudou em outro aparelho. Atualize e confira.';end if;$old$;
  round_extra constant text := $new$,'revision',coalesce((r->>'revision')::bigint,0)+1$new$;
  period_extra text := E'\n' || $new$ if action in ('reopen','restoreSession') then s:=jsonb_set(s,'{openRevision}',s->'revision');end if;$new$;
begin
  -- Match the newline written by the original migration, not this checkout.
  if strpos(source,E'\r'||period_extra)>0 then period_extra:=E'\r'||period_extra;end if;
  if check_start < 1 or check_end <= check_start
     or array_length(string_to_array(source,'before_value:=s;'),1) is distinct from 2
     or (strpos(source,moved)>0) is distinct from (strpos(source,'before_value:=s;') between check_start and check_end)
     or (strpos(source,moved)>0 and (strpos(source,moved)<=check_end
         or array_length(string_to_array(source,moved),1) is distinct from 2))
     or array_length(string_to_array(source,round_extra),1) is distinct from 2
     or array_length(string_to_array(source,period_extra),1) is distinct from 2 then
    raise exception 'Versão inesperada de poker_command_before_legacy. Confira antes de reverter.';
  end if;
  source := overlay(source placing old_check from check_start for check_end - check_start + length('-- concurrency-v1-end'));
  source := replace(source,moved,'before_value:=s;');
  source := replace(source,round_extra,'');
  source := replace(source,period_extra,'');
  execute source;
end;
$rollback$;
