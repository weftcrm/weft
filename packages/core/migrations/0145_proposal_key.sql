-- SPDX-License-Identifier: AGPL-3.0-only
-- A plugin screen can give its proposal a key of its own. The app makes the identifier of the
-- proposal from the company, the plugin, the key and a number, so the same key is the same proposal
-- on every device. These functions say what became of it.

-- The quote where the lines of a proposal were saved first. The history forgets a line after a
-- year, so the fact is the last place to look: the quote and its lines stay.
create function weft.quote_proposal_home(p_ids uuid[]) returns weft.quotes
language sql stable set search_path='' as $$
  select h from weft.quotes h where h.id=coalesce(
    (select q.id from weft.quotes q where q.id=any(p_ids) limit 1),
    (select l.quote_id from weft.quote_lines l where l.id=any(p_ids) limit 1),
    (select f.quote_id from weft.quote_line_facts f where f.line_id=any(p_ids) limit 1))
$$;
revoke all on function weft.quote_proposal_home(uuid[]) from public;

-- As in 0138, for the identifier of a line or of the proposal.
create or replace function weft.quote_proposal_place(p_line uuid) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare home weft.quotes;
begin
  perform weft.require_web_credential();
  home:=weft.quote_proposal_home(array[p_line]);
  if home.id is null then return null; end if;
  return jsonb_build_object('quote',(select jsonb_build_object('id',q.id,'number',q.number,'revision',q.revision,
    'title',q.title) from weft.quotes_for(home.contact_id) q where q.id=home.id));
end $$;

-- One form for a line of a proposal, to compare two of them. The order of the parts says nothing.
create function weft.proposal_line(p_kind text,p_data jsonb) returns jsonb
language sql immutable set search_path='' as $$
  select jsonb_build_object('kind',p_kind,'data',case when jsonb_typeof(p_data->'parts')='array'
    then p_data||jsonb_build_object('parts',(select jsonb_agg(x order by x) from jsonb_array_elements(p_data->'parts') x))
    else p_data end)
$$;
revoke all on function weft.proposal_line(text,jsonb) from public;

-- What became of the proposal of a key, for the contact of the open screen:
--   free       not saved
--   closed     its quote was cancelled: the key may make another proposal
--   same       the last revision holds these lines, with that quote
--   different  the last revision holds other lines of this proposal, with that quote
--   exists     saved where this person may not read it, or for another contact, and nothing else.
-- A line that was saved is never edited. So one that a revision still holds has its position, its
-- kind and its data, and what a person changes by hand is not compared.
create function weft.quote_proposal_key(p_contact uuid,p_proposal uuid,p_lines uuid[],p_proposed jsonb) returns jsonb
language plpgsql stable security definer set search_path='' as $$
declare person uuid:=weft.require_web_credential(); home weft.quotes; latest weft.quotes; shown jsonb; saved jsonb; asked jsonb;
begin
  home:=weft.quote_proposal_home(p_proposal||p_lines);
  if home.id is null then return '{"status":"free"}'; end if;
  select q.* into latest from weft.quotes q where q.lineage=home.lineage order by q.revision desc limit 1;
  select jsonb_build_object('id',q.id,'number',q.number,'revision',q.revision,'title',q.title) into shown
    from weft.quotes_for(p_contact) q join weft.contacts c on c.id=q.contact_id
    where q.id=latest.id and weft.grant_covers(person,'quote','read','{lines}',q.id,array[c.site_id],c.assignee);
  if shown is null then return '{"status":"exists"}'; end if;
  if latest.status='cancelled' then return '{"status":"closed"}'; end if;
  select jsonb_agg(x order by x) into saved from (
    select weft.proposal_line(l.kind,l.data) x from weft.quote_lines o join weft.quote_lines l
      on l.quote_id=latest.id and l.position=o.position and l.kind=o.kind and l.data=o.data
      where o.quote_id=home.id and o.id=any(p_lines)) held;
  select jsonb_agg(x order by x) into asked from (
    select weft.proposal_line(p->>'kind',p->'data') x from jsonb_array_elements(p_proposed) p) proposed;
  return jsonb_build_object('status',case when saved=asked then 'same' else 'different' end,'quote',shown);
end $$;
revoke all on function weft.quote_proposal_key(uuid,uuid,uuid[],jsonb) from public;
grant execute on function weft.quote_proposal_key(uuid,uuid,uuid[],jsonb) to weft_business;
