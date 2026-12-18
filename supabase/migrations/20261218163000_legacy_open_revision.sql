-- Extend the v1 command in place. No backfill: initialize old tables under
-- the existing row lock on their first successful write. Preserve receipts.
do $migration$
declare
  source text := pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure);
  marker constant text := '-- concurrency-v1-start';
  previous constant text := 'before_value:=s;';
  moved constant text := '/* audit-v2: captured before revisions */';
  patch constant text := $patch$
 before_value:=s;
 if s->>'status'='active' and s->>'deletedAt' is null then
   if s->>'restoredAt' is not null and s->>'openRestoredAt' is distinct from s->>'restoredAt' then
     -- An old client may have restored this session during a rollback.
     -- Bind the revision to this restoration once, under the session lock.
     s:=s||jsonb_build_object('openRevision',s->'revision','openRestoredAt',s->'restoredAt');
   elsif (s->'closures'->-1->>'revision')::bigint>=coalesce((s->>'openRevision')::bigint,0) then
     -- After a close, the next revision that can accept writes is reopen.
     s:=jsonb_set(s,'{openRevision}',to_jsonb((s->'closures'->-1->>'revision')::bigint+1));
   end if;
 end if;$patch$;
begin
  if strpos(source,moved)>0 and strpos(replace(source,E'\r\n',E'\n'),marker||replace(patch,E'\r\n',E'\n'))>0 then
    return;
  end if;
  if strpos(source,moved)>0
     or array_length(string_to_array(source,marker),1) is distinct from 2
     or array_length(string_to_array(source,previous),1) is distinct from 2
     or strpos(source,'select data into s from public.poker_sessions where id=sid for update;') not between 1 and strpos(source,marker)
     or strpos(source,'-- concurrency-v1-end')<=strpos(source,marker)
     or strpos(source,previous)<=strpos(source,'-- concurrency-v1-end') then
    raise exception 'Versão inesperada de poker_command_before_legacy. Confira a migração de concorrência antes de continuar.';
  end if;
  source:=replace(source,previous,moved);
  source:=replace(source,marker,marker||patch);
  execute source;
end;
$migration$;
