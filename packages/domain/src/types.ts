import type { QuestionRange } from './question-range.js';
export type DateKind = 'closed' | 'occurred';
export interface IngestCommandRequest { content: string; source_path: string; source_name?: string; tag?: string | null; event_date?: string | null; date_kind?: string | null; expected_text_hash?: string }
export interface IngestFileResult { file_id:string; source_path:string; source_name:string; chunk_count:number; updated_at:string; tag:string|null; event_date:string|null; date_kind:DateKind|null; reused_chunks?:number }
/** One row of the document library. Never carries the text. */
export interface DocumentSummary { file_id:string; source_path:string; source_name:string; chunk_count:number; updated_at:string; tag:string|null; event_date:string|null; date_kind:DateKind|null; has_text:boolean }
export interface DocumentChunkRange { chunk_index:number; char_start:number; char_end:number }
/** One stored document with its text. `content` is null and `chunks` empty when it was ingested before the text was stored. */
export interface DocumentText extends DocumentSummary { size_bytes:number; content:string|null; chunks:DocumentChunkRange[]; text_hash:string|null }
export interface DeleteFileResult { file_id:string; source_path:string; deleted_chunks:number }
export interface SetDateResult { file_id:string; source_path:string; event_date:string|null; date_kind:DateKind|null }
export interface SetTagResult { file_id:string|null; source_path:string; tag:string|null }
export interface ChatSource { file_id:string; source_path:string; chunk_index:number; similarity:number; snippet:string; event_date:string|null; date_kind:DateKind|null }
export type RagErrorCode='VALIDATION_ERROR'|'NOT_FOUND'|'DIMENSION_MISMATCH'|'EMBEDDING_PROVIDER_ERROR'|'GENERATION_PROVIDER_ERROR'|'REPOSITORY_ERROR'|'UNSUPPORTED_MEDIA_TYPE'|'LIMIT_EXCEEDED'|'EDIT_CONFLICT'|'RATE_LIMITED'|'TOO_MANY_STREAMS'|'INTERNAL_ERROR';
export type ChatNoticeCode = RagErrorCode|'FOLLOW_UP_NOT_REWRITTEN'|'SESSION_NOT_SUMMARIZED';
export interface ChatNotice { code:ChatNoticeCode; message:string; reason?:string }
export interface ChatGenerationResult { answer:string; sources:ChatSource[]; notice?:ChatNotice; question_range?:QuestionRange }
export type IngestStage = 'validate' | 'embed' | 'store';
/** A fixed word that refines an ingest failure `code` (spec 0012). Code reads it, never the message text. */
export type IngestFailureReason = 'timeout' | 'rate_limited' | 'daily_quota' | 'provider_failed' | 'not_configured' | 'text_not_stored';
/** Why one file of an ingest failed: which step, and whether trying again may help. */
export interface IngestFailure { source_path:string; error:string; code:RagErrorCode; stage:IngestStage; retryable:boolean; attempts?:number; reason?:IngestFailureReason }
export interface BatchSummary<T> { succeeded:T[]; failed:IngestFailure[]; has_failures:boolean }
export type IngestRetryCause = 'timeout' | 'rate_limited' | 'server' | 'network';
export interface IngestProgressData { source_path:string; chunks_total:number; chunks_ready:number; chunks_reused:number }
export interface IngestRetryData { source_path:string; group:number; attempt:number; max_attempts:number; wait_ms:number; cause:IngestRetryCause }
export interface IngestQuotaWaitData { source_path:string; group:number; wait_ms:number }
export type IngestSseEvent =
  | { event:'file_start'; data:{ source_path:string; index:number; total_files:number } }
  | { event:'progress'; data:IngestProgressData }
  | { event:'retry'; data:IngestRetryData }
  | { event:'quota_wait'; data:IngestQuotaWaitData }
  | { event:'file_done'; data:IngestFileResult }
  | { event:'file_failed'; data:IngestFailure }
  | { event:'done'; data:BatchSummary<IngestFileResult> }
  | { event:'error'; data:{ code:RagErrorCode; message:string } };
export interface SseEvent { event:'sources'|'session'|'token'|'notice'|'error'|'done'; data: Record<string, unknown> }
export interface PublicConfig { jiraBaseUrl: string | null; chatSession: { maxBytes: number; maxTurns: number; idleMinutes: number } }
export const DEFAULT_CHUNK_SIZE=1000, DEFAULT_CHUNK_OVERLAP=200, DEFAULT_TOP_K=5, TAG_PATTERN=/^[a-z0-9][a-z0-9._-]{0,63}$/;
export function deriveTag(path:string):string|null { const first=path.split('/')[0]; return first && !first.includes('.') ? first.toLowerCase() : null }
export function normalizeTag(raw:string):string|null { const tag=raw.trim().toLowerCase().replace(/\s+/g,'-').slice(0,64); return tag || null }
