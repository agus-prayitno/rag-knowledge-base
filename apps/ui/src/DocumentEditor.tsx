import { useEffect, useRef, useState } from 'react';
import { Loader2 } from 'lucide-react';
import {
  INGEST_MAX_CHUNKS_PER_FILE, INGEST_MAX_FILE_BYTES, chunkText, describeLimitViolation, fileBytesViolation, fileChunksViolation,
  normalizeDocumentText, sha256Hex, utf8ByteLength, type DocumentText, type IngestFailure,
} from '@rag/domain';
import { API_BASE, busyMessage, retryHintSeconds } from './api.js';
import { readSse } from './sse.js';

const COUNT_DEBOUNCE_MS = 200;
const nf = (n: number) => n.toLocaleString('en-US');

/** What a stored document looks like to the editor: it only opens on one with text and a fingerprint. */
export type EditableDocument = DocumentText & { content: string; text_hash: string };
export const isEditable = (doc: DocumentText): doc is EditableDocument => doc.has_text && doc.content !== null && doc.text_hash !== null;

const CONFLICT_TEXT = 'Someone changed this document since you opened it, so your edit was not saved.';
const LOST_TEXT = 'The connection was lost and the save could not be confirmed. Your text is still here, press Save to try again.';

type Notice =
  | { kind: 'error'; text: string }
  | { kind: 'conflict'; text: string }
  | { kind: 'busy'; until: number };

/** The one message the dialog shows for a failed file, chosen by its code (spec 0011). */
export function failureMessage(failure: Pick<IngestFailure, 'code' | 'error' | 'retryable'>): string {
  switch (failure.code) {
    case 'EDIT_CONFLICT': return CONFLICT_TEXT;
    case 'LIMIT_EXCEEDED': return failure.error;
    case 'EMBEDDING_PROVIDER_ERROR':
      return failure.retryable ? 'Embedding failed, try Save again.' : /daily quota/i.test(failure.error) ? 'The embedding quota for today is used up. Saving cannot work until tomorrow.' : failure.error;
    case 'REPOSITORY_ERROR': return 'The save could not be stored, try again.';
    case 'NOT_FOUND': return 'This document no longer exists.';
    case 'VALIDATION_ERROR': return /no stored text/i.test(failure.error) ? 'This document has no stored text. Ingest the file again before editing it.' : failure.error;
    default: return failure.error;
  }
}

export interface EditorProps {
  doc: EditableDocument;
  /** The save went through. The parent reads the stored document again. */
  onSaved: (reread?: DocumentText) => void;
  /** Cancel pressed. The parent decides whether unsaved edits need asking about first. */
  onCancel: () => void;
  /** Load latest replaced the base, so the parent's copy of the document should follow. */
  onLatest: (doc: DocumentText) => void;
  onState: (state: { dirty: boolean; saving: boolean }) => void;
}

export function DocumentEditor({ doc, onSaved, onCancel, onLatest, onState }: EditorProps) {
  const [base, setBase] = useState<EditableDocument>(doc);
  const [draft, setDraft] = useState(doc.content);
  const [counts, setCounts] = useState<{ for: string; bytes: number; chunks: number }>(() => ({ for: doc.content, bytes: utf8ByteLength(doc.content), chunks: chunkText(normalizeDocumentText(doc.content)).chunks.length }));
  const [saving, setSaving] = useState(false);
  const [line, setLine] = useState('');
  const [notice, setNotice] = useState<Notice | null>(null);
  const [now, setNow] = useState(() => Date.now());
  const [loadingLatest, setLoadingLatest] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  const alertButtonRef = useRef<HTMLButtonElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const waitRef = useRef<{ kind: 'retry' | 'quota'; until: number } | null>(null);
  const [wait, setWait] = useState<{ kind: 'retry' | 'quota'; until: number } | null>(null);

  const dirty = normalizeDocumentText(draft) !== normalizeDocumentText(base.content);
  useEffect(() => { onState({ dirty, saving }); }, [dirty, saving]);
  useEffect(() => () => { onState({ dirty: false, saving: false }); abortRef.current?.abort(); }, []);
  useEffect(() => { textRef.current?.focus(); }, []);
  useEffect(() => { if (notice?.kind === 'conflict') alertButtonRef.current?.focus(); }, [notice]);

  // Chunking up to 1 MiB on every key would stutter, so the counts follow the draft 200 ms later.
  useEffect(() => {
    if (counts.for === draft) return;
    const timer = setTimeout(() => setCounts({ for: draft, bytes: utf8ByteLength(draft), chunks: chunkText(normalizeDocumentText(draft)).chunks.length }), COUNT_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [draft, counts.for]);

  // One tick a second while a countdown shows.
  const busyUntil = notice?.kind === 'busy' ? notice.until : 0;
  useEffect(() => {
    if (!busyUntil && !wait) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [busyUntil, wait]);
  useEffect(() => { if (busyUntil && now >= busyUntil) setNotice(null); }, [now, busyUntil]);

  // The browser's own warning when the page is left with work that would be lost.
  useEffect(() => {
    if (!dirty && !saving) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, saving]);

  // Back from the back forward cache: the request was cancelled with the page, so nothing was saved.
  useEffect(() => {
    const onShow = (event: PageTransitionEvent) => {
      if (!event.persisted || !abortRef.current) return;
      abortRef.current = null; setSaving(false); setLine('');
      setNotice({ kind: 'error', text: 'The save was interrupted and was not saved. Press Save to try again.' });
    };
    window.addEventListener('pageshow', onShow);
    return () => window.removeEventListener('pageshow', onShow);
  }, []);

  const limitMessage = (() => {
    if (counts.for !== draft) return '';
    const violation = fileBytesViolation(draft) ?? fileChunksViolation(counts.chunks);
    return violation ? describeLimitViolation(violation) : '';
  })();
  const unchanged = !dirty;
  const blank = !draft.trim();
  const busy = busyUntil > now;
  const saveDisabled = saving || loadingLatest || unchanged || blank || counts.for !== draft || Boolean(limitMessage) || busy;

  /** Reads the stored document. Null when it cannot be read (gone or the network failed). */
  const readStored = async (): Promise<{ doc: DocumentText } | { error: string; gone: boolean }> => {
    try {
      const res = await fetch(`${API_BASE}/document?source_path=${encodeURIComponent(base.source_path)}`);
      if (res.status === 404) return { error: 'This document no longer exists.', gone: true };
      if (!res.ok) return { error: 'Could not read the stored document. Check your connection and try again.', gone: false };
      return { doc: await res.json() as DocumentText };
    } catch { return { error: 'Could not read the stored document. Check your connection and try again.', gone: false }; }
  };

  /** The stream ended without a verdict, or a conflict came back: if the stored text is already my draft, the save went through. */
  const settleUnknown = async (conflict: boolean) => {
    const unconfirmed: Notice = conflict ? { kind: 'conflict', text: CONFLICT_TEXT } : { kind: 'error', text: LOST_TEXT };
    const stored = await readStored();
    if (!('doc' in stored)) { setNotice(stored.gone ? { kind: 'error', text: stored.error } : unconfirmed); return; }
    let mine: string;
    // Hashing can throw (no `crypto.subtle` on a page served over plain HTTP): then the outcome stays unconfirmed.
    try { mine = await sha256Hex(normalizeDocumentText(draft)); } catch { setNotice(unconfirmed); return; }
    if (stored.doc.text_hash === mine) { onSaved(stored.doc); return; }
    setNotice(unconfirmed);
  };

  const save = async () => {
    if (saveDisabled) return;
    const controller = new AbortController();
    abortRef.current = controller;
    setSaving(true); setNotice(null); setLine('Preparing'); waitRef.current = null; setWait(null);
    const out: { verdict: 'done' | 'failed' | 'unknown'; failure?: IngestFailure; streamError?: string } = { verdict: 'unknown' };
    try {
      const res = await fetch(`${API_BASE}/ingest/stream`, {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ files: [{ source_path: base.source_path, source_name: base.source_name, content: draft, expected_text_hash: base.text_hash }] }),
      });
      if (res.status === 429) {
        const seconds = await retryHintSeconds(res);
        setNotice({ kind: 'busy', until: Date.now() + seconds * 1000 }); setNow(Date.now());
        out.verdict = 'failed';
      } else if (!res.ok || !res.body) {
        const envelope = (await res.json().catch(() => null) as { error?: { message?: string } } | null)?.error;
        out.streamError = envelope?.message ?? `Request failed (${res.status}). Please try again shortly.`;
        out.verdict = 'failed';
      } else {
        await readSse(res.body, (kind, data) => {
          if (kind === 'progress') {
            const ready = data.chunks_ready >= data.chunks_total;
            // A progress ends a retry wait, but a quota wait stays until its time passes, since a later group may still be waiting.
            const keep = !ready && waitRef.current?.kind === 'quota' && waitRef.current.until > Date.now();
            if (!keep) { waitRef.current = null; setWait(null); }
            setLine(ready ? 'Saving' : `Embedding ${data.chunks_ready} / ${data.chunks_total}`);
          }
          if (kind === 'retry') { waitRef.current = { kind: 'retry', until: Date.now() + data.wait_ms }; setWait(waitRef.current); setNow(Date.now()); setLine(`Retrying (attempt ${data.attempt} of ${data.max_attempts})`); }
          if (kind === 'quota_wait') { waitRef.current = { kind: 'quota', until: Date.now() + data.wait_ms }; setWait(waitRef.current); setNow(Date.now()); setLine('Waiting for quota'); }
          if (kind === 'file_done') out.verdict = 'done';
          if (kind === 'file_failed') { out.verdict = 'failed'; out.failure = data as IngestFailure; }
          if (kind === 'error') { out.verdict = 'failed'; out.streamError = data.message; }
        });
      }
    } catch {
      if (controller.signal.aborted) return;
      out.verdict = 'unknown';
    }
    if (controller.signal.aborted) return;
    abortRef.current = null;
    waitRef.current = null; setWait(null); setLine('');
    // Whatever happens below, the save ends here: the editor must never stay locked in saving.
    try {
      if (out.verdict === 'done') { onSaved(); return; }
      if (out.verdict === 'failed') {
        const { failure, streamError } = out;
        if (failure?.code === 'EDIT_CONFLICT') { await settleUnknown(true); return; }
        if (failure) setNotice({ kind: 'error', text: failureMessage(failure) });
        else if (streamError) setNotice({ kind: 'error', text: streamError });
        return;
      }
      await settleUnknown(false);
    } finally {
      setSaving(false);
    }
  };

  const copyMine = async () => {
    try { await navigator.clipboard.writeText(draft); setLine('Your text was copied.'); }
    catch { setLine('Could not copy. Select the text and copy it yourself.'); }
  };
  const loadLatest = async () => {
    setLoadingLatest(true);
    const stored = await readStored();
    setLoadingLatest(false);
    if ('error' in stored) { setNotice({ kind: 'error', text: stored.error }); return; }
    const latest = stored.doc;
    if (!isEditable(latest)) { setNotice({ kind: 'error', text: 'This document has no stored text. Ingest the file again before editing it.' }); return; }
    setBase(latest); setDraft(latest.content); setNotice(null); setLine('Loaded the latest text.');
    onLatest(latest);
    textRef.current?.focus();
  };

  const wantsWait = wait && wait.until > now ? Math.max(1, Math.ceil((wait.until - now) / 1000)) : 0;
  const statusText = saving ? `${line}${wantsWait ? `, ${wantsWait}s` : ''}` : line;
  const counter = `${nf(counts.bytes)} of ${nf(INGEST_MAX_FILE_BYTES)} bytes · ${nf(counts.chunks)} of ${nf(INGEST_MAX_CHUNKS_PER_FILE)} chunks`;

  return (
    <div className="doc-editor">
      <textarea
        ref={textRef} className="doc-textarea" aria-label={`Text of ${base.source_name}`} value={draft} spellCheck={false}
        disabled={saving} onChange={(e) => setDraft(e.target.value)}
      />
      <p className={`doc-counts ${limitMessage ? 'field-error' : ''}`}>{counter}{limitMessage ? ` · ${limitMessage}` : ''}{blank ? ' · The text cannot be empty.' : ''}</p>
      <p className="doc-status" role="status">{saving && <Loader2 size={12} className="animate-spin" />} {statusText || (saving ? 'Saving' : '')}</p>
      {notice && (
        <div className="doc-alert" role="alert">
          {notice.kind === 'busy' ? busyMessage(Math.max(1, Math.ceil((notice.until - now) / 1000))) : notice.text}
          {notice.kind === 'conflict' && (
            <span className="doc-alert-actions">
              <button ref={alertButtonRef} type="button" onClick={() => void copyMine()}>Copy my text</button>
              <button type="button" disabled={loadingLatest} onClick={() => void loadLatest()}>Load latest</button>
            </span>
          )}
        </div>
      )}
      <div className="doc-editor-actions">
        <button type="button" className="doc-save" disabled={saveDisabled} onClick={() => void save()}>{saving ? 'Saving…' : 'Save'}</button>
        <button type="button" disabled={saving} onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
