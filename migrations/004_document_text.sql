alter table rag_documents add column if not exists content text;
alter table rag_chunks add column if not exists char_start integer;
alter table rag_chunks add column if not exists char_end integer;
do $$ begin
  if not exists (select 1 from pg_constraint where conname = 'rag_chunks_char_range_chk') then
    alter table rag_chunks add constraint rag_chunks_char_range_chk
      check ((char_start is null and char_end is null) or (char_start >= 0 and char_end > char_start));
  end if;
end $$;
