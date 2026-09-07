begin;

create schema if not exists osborn_brain;

create table if not exists osborn_brain.ledger_head (
  authority_key smallint primary key check (authority_key = 1),
  schema_version integer not null,
  event_count bigint not null check (event_count >= 0),
  last_offset bigint not null check (last_offset >= 0),
  check (event_count = last_offset)
);

insert into osborn_brain.ledger_head (
  authority_key,
  schema_version,
  event_count,
  last_offset
) values (1, 1, 0, 0)
on conflict (authority_key) do nothing;

create table if not exists osborn_brain.events (
  "offset" bigint primary key,
  event_id text not null unique,
  idempotency_key text not null unique,
  event_json jsonb not null,
  check (event_id ~ '^evt_[0-9A-HJKMNP-TV-Z]{26}$'),
  check (event_json->>'offset' = "offset"::text),
  check (event_json->>'event_id' = event_id),
  check (event_json->>'idempotency_key' = idempotency_key)
);

create or replace function osborn_brain.enforce_contiguous_event_offset()
returns trigger
language plpgsql
as $$
declare expected_offset bigint;
begin
  select last_offset + 1
  into expected_offset
  from osborn_brain.ledger_head
  where authority_key = 1
  for update;
  if new."offset" <> expected_offset then
    raise exception 'event offset must be contiguous' using errcode = '55000';
  end if;
  return new;
end;
$$;

create or replace function osborn_brain.reject_event_mutation()
returns trigger
language plpgsql
as $$
begin
  raise exception 'events are append-only' using errcode = '55000';
end;
$$;

drop trigger if exists events_require_contiguous_insert on osborn_brain.events;
create trigger events_require_contiguous_insert
before insert on osborn_brain.events
for each row execute function osborn_brain.enforce_contiguous_event_offset();

drop trigger if exists events_reject_update on osborn_brain.events;
create trigger events_reject_update
before update on osborn_brain.events
for each row execute function osborn_brain.reject_event_mutation();

drop trigger if exists events_reject_delete on osborn_brain.events;
create trigger events_reject_delete
before delete on osborn_brain.events
for each row execute function osborn_brain.reject_event_mutation();

commit;
