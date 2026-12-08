alter table rag_chunks add column if not exists embedding_model text;
update rag_chunks set embedding_model = 'gemini-embedding-2' where embedding_model is null;
create index if not exists rag_chunks_reuse_idx on rag_chunks (content_hash, embedding_model);
