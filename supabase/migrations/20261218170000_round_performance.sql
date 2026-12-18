-- Retain full session validation under the same row lock. Sum investments once,
-- group cards by owner only when an individual excess is possible (minimum two),
-- and append a new round without copying a growing array once for each old round.
do $perf$
declare
  validator text := pg_get_functiondef('poker_private.poker_validate_session(jsonb)'::regprocedure);
  command text := pg_get_functiondef('poker_private.poker_command_before_legacy(jsonb)'::regprocedure);
  source text;
  patch record;
  needle text;
  replacement text;
begin
  for patch in select * from (values
    ('validator', $from$if poker_private.poker_invested(s,pid)<0 then raise exception 'Investimento negativo'; end if;
 total:=total+poker_private.poker_invested(s,pid);$from$,
     $to$count_value:=poker_private.poker_invested(s,pid);
 if count_value<0 then raise exception 'Investimento negativo'; end if;
 total:=total+count_value;$to$),
    ('validator', $from$foreach pid in array ids loop$from$,
     $to$if jsonb_array_length(r->'cards')>2 then$to$),
    ('validator', $from$if (select count(*) from jsonb_array_elements(r->'cards') item where item->>'owner'=pid)>(case s->>'variant' when 'texas' then 2 when 'omaha' then 4 else 5 end) then raise exception 'Cartas individuais em excesso';end if;
 end loop;$from$,
     $to$if exists(
     select 1 from jsonb_array_elements(r->'cards') item
     where item->>'owner'=any(ids)
     group by item->>'owner'
     having count(*)>(case s->>'variant' when 'texas' then 2 when 'omaha' then 4 else 5 end)
   ) then raise exception 'Cartas individuais em excesso';end if;
 end if;$to$),
    ('command', $from$if r is not null then$from$,
     $to$found_item:=r is not null; if found_item then$to$),
    ('command', $from$arr:='[]';found_item:=false;for e in select * from jsonb_array_elements(s->'rounds') loop if e->>'id'=p->>'id' then e:=r;found_item:=true;end if;arr:=arr||jsonb_build_array(e);end loop;
 if not found_item then arr:=arr||jsonb_build_array(r);end if;$from$,
     $to$if found_item then
   select jsonb_agg(case when item->>'id'=p->>'id' then r else item end order by ord)
     into arr from jsonb_array_elements(s->'rounds') with ordinality as t(item,ord);
 else
   arr:=(s->'rounds')||jsonb_build_array(r);
 end if;$to$)
  ) as patches(target, prior, next) loop
    source:=case patch.target when 'validator' then validator else command end;
    -- Support existing SQL bodies loaded from either LF or CRLF checkouts.
    needle:=replace(patch.prior,E'\r\n',E'\n');
    replacement:=replace(patch.next,E'\r\n',E'\n');
    if strpos(source,needle)=0 then
      needle:=replace(needle,E'\n',E'\r\n');
      replacement:=replace(replacement,E'\n',E'\r\n');
    end if;
    if array_length(string_to_array(source,needle),1) is distinct from 2 then
      raise exception 'Versão inesperada em %. Confira a definição antes de alterar o processamento de rodadas.',patch.target;
    end if;
    source:=replace(source,needle,replacement);
    if patch.target='validator' then validator:=source; else command:=source; end if;
  end loop;
  execute validator;
  execute command;
end;
$perf$;
