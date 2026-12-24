-- SPDX-License-Identifier: AGPL-3.0-only
-- A restored copy keeps the work of an unknown holder under one technical
-- holder. The mark says that it is never a person: it cannot be active, so it
-- has no session, no reset link and no new work, and it takes no role, no
-- location and no sign-in. No action on people reaches it and no list of
-- people shows it.
alter table weft_auth.users add column technical boolean not null default false,
  add constraint users_technical_never_enters
    check (not technical or (deactivated_at is not null and not two_factor_enabled));
create unique index users_one_technical on weft_auth.users(technical) where technical;

create function weft.technical_holder() returns uuid language sql stable security definer set search_path='' as
$$ select id from weft_auth.users where technical $$;
revoke all on function weft.technical_holder() from public;

create function weft.refuse_technical_holder() returns trigger language plpgsql security definer set search_path='' as $$
begin
  if new.user_id=weft.technical_holder() then
    raise exception 'the technical holder is not a person' using errcode='42501';
  end if;
  return new;
end $$;
revoke all on function weft.refuse_technical_holder() from public;
create trigger technical_holder before insert or update of user_id on weft.user_roles
  for each row execute function weft.refuse_technical_holder();
create trigger technical_holder before insert or update of user_id on weft.user_sites
  for each row execute function weft.refuse_technical_holder();
create trigger technical_holder before insert or update of user_id on weft_auth.accounts
  for each row execute function weft.refuse_technical_holder();

do $patch$
declare r record; src text;
begin
  for r in select * from (values
    -- Every action on a person, and the list of locked accounts, ask here.
    ('grant_covers(uuid,text,text,text[],uuid,uuid[],uuid)','is null
       and exists (','is null
       and (p_resource=''user'' and p_record=weft.technical_holder()) is not true
       and exists ('),
    ('team_members()','from weft_auth.users u order by','from weft_auth.users u where not u.technical order by'),
    ('team_access()','from weft_auth.users u order by','from weft_auth.users u where not u.technical order by'),
    -- Every change that makes somebody active passes here. While a restored
    -- copy is under review only the console admits people.
    ('team_other_person(uuid)','    return person;','    if person.technical or (person.deactivated_at is not null
       and pg_catalog.obj_description(''weft_meta''::pg_catalog.regnamespace,''pg_namespace'')=''review'') then
      raise exception ''only the console of a restored copy admits this person'' using errcode = ''42501'';
    end if;
    return person;')
  ) changes(signature,needle,replacement) loop
    src:=pg_get_functiondef(('weft.'||r.signature)::regprocedure);
    if strpos(src,r.needle)=0 then raise exception 'Missing boundary in %',r.signature; end if;
    execute replace(src,r.needle,r.replacement);
  end loop;
end $patch$;
