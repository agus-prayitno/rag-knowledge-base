alter table rag_documents add column if not exists event_date date;
alter table rag_documents add column if not exists date_kind text;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'rag_documents_date_kind_check') then
    alter table rag_documents add constraint rag_documents_date_kind_check
      check (date_kind is null or (event_date is not null and date_kind in ('closed', 'occurred')));
  end if;
end $$;
create index if not exists rag_documents_event_date_idx on rag_documents (event_date);
