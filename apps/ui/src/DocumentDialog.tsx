import { useEffect, useRef, useState } from 'react';
import { Copy, Download, Link as LinkIcon, Loader2, X } from 'lucide-react';
import { formatDateLabel, type DocumentText } from '@rag/domain';
import { documentHash } from './document-link.js';

/** What the dialog shows. `loading` and `error` still know which document was asked for. */
export type ViewerState = {
  path: string;
  chunk?: number;
  /** The link asked for a passage that cannot be shown (a bad number is enough to say so). */
  passageRequested: boolean;
} & (
  | { phase: 'loading' }
  | { phase: 'ready'; doc: DocumentText }
  | { phase: 'not_found' }
  | { phase: 'error'; message: string }
);

export const formatSize = (bytes: number) => bytes < 1024 ? `${bytes} bytes` : `${(bytes / 1024).toFixed(1)} KB`;
const lastSegment = (path: string) => path.split('/').at(-1) || path;
const FOCUSABLE = 'button:not(:disabled), [href], input:not(:disabled), [tabindex]:not([tabindex="-1"])';

/** Splits the text around the one chunk range that is marked. Overlapping neighbours are not marked. */
function splitAtChunk(doc: DocumentText, chunk: number | undefined) {
  const range = chunk === undefined ? undefined : doc.chunks.find((c) => c.chunk_index === chunk);
  if (!doc.content || !range) return null;
  return { before: doc.content.slice(0, range.char_start), marked: doc.content.slice(range.char_start, range.char_end), after: doc.content.slice(range.char_end) };
}

export function DocumentDialog({ state, onClose, onRetry }: { state: ViewerState; onClose: () => void; onRetry: () => void }) {
  const dialogRef = useRef<HTMLDivElement>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const markRef = useRef<HTMLElement>(null);
  const [message, setMessage] = useState('');
  const doc = state.phase === 'ready' ? state.doc : null;
  const parts = doc ? splitAtChunk(doc, state.chunk) : null;
  const missingPassage = state.passageRequested && state.phase === 'ready' && !parts;

  useEffect(() => { closeRef.current?.focus(); }, []);
  useEffect(() => { setMessage(''); }, [state.path, state.chunk]);
  useEffect(() => { markRef.current?.scrollIntoView?.({ block: 'center' }); }, [parts]);

  const onKeyDown = (event: React.KeyboardEvent) => {
    if (event.key === 'Escape') { event.stopPropagation(); onClose(); return; }
    if (event.key !== 'Tab') return;
    const items = [...(dialogRef.current?.querySelectorAll<HTMLElement>(FOCUSABLE) ?? [])];
    if (!items.length) { event.preventDefault(); return; }
    const first = items[0], last = items[items.length - 1], active = document.activeElement;
    if (event.shiftKey && (active === first || !dialogRef.current?.contains(active))) { event.preventDefault(); last.focus(); }
    else if (!event.shiftKey && (active === last || !dialogRef.current?.contains(active))) { event.preventDefault(); first.focus(); }
  };

  const copy = async (text: string, done: string) => {
    try { await navigator.clipboard.writeText(text); setMessage(done); }
    catch { setMessage('Could not copy. Your browser did not allow it.'); }
  };
  const download = () => {
    if (!doc?.content) return;
    const url = URL.createObjectURL(new Blob([doc.content], { type: 'text/plain' }));
    const link = document.createElement('a');
    link.href = url; link.download = doc.source_name; document.body.appendChild(link); link.click(); link.remove();
    URL.revokeObjectURL(url);
  };
  const hasText = Boolean(doc?.has_text && doc.content !== null);
  const title = doc?.source_name ?? lastSegment(state.path);

  return (
    <div className="doc-overlay" onMouseDown={(e) => { if (e.target === e.currentTarget) onClose(); }}>
      <div ref={dialogRef} className="doc-dialog" role="dialog" aria-modal="true" aria-labelledby="doc-dialog-title" onKeyDown={onKeyDown}>
        <div className="doc-head">
          <h2 id="doc-dialog-title">{title}</h2>
          <button ref={closeRef} type="button" className="doc-close" aria-label="Close" onClick={onClose}><X size={16} /></button>
        </div>
        {doc && (
          <p className="doc-meta">
            {doc.tag ? `Tag ${doc.tag}` : 'No tag'} · {doc.event_date ? formatDateLabel(doc.event_date, doc.date_kind) : 'no date'} · {formatSize(doc.size_bytes)} · Last changed {new Date(doc.updated_at).toLocaleString()}
          </p>
        )}
        <div className="doc-actions">
          <button type="button" disabled={!hasText} onClick={() => void copy(doc!.content!, 'Text copied.')}><Copy size={13} /> Copy text</button>
          <button type="button" disabled={!hasText} onClick={download}><Download size={13} /> Download</button>
          <button type="button" onClick={() => void copy(`${window.location.origin}${window.location.pathname}${documentHash(state.path, state.chunk)}`, 'Link copied.')}><LinkIcon size={13} /> Copy link</button>
        </div>
        <p className="doc-status" role="status">{message}</p>
        {missingPassage && <p className="doc-note">That passage is no longer in this document</p>}
        <div className="doc-body">
          {state.phase === 'loading' && <p className="doc-loading"><Loader2 size={16} className="animate-spin" /> Loading the document…</p>}
          {state.phase === 'not_found' && <p>This document no longer exists.</p>}
          {state.phase === 'error' && <p className="field-error">{state.message} <button type="button" className="doc-retry" onClick={onRetry}>Retry</button></p>}
          {doc && !hasText && <p>The text of this document is not stored yet. Re ingest the file to view it.</p>}
          {doc && hasText && (parts
            ? <pre className="doc-text">{parts.before}<mark ref={markRef}>{parts.marked}</mark>{parts.after}</pre>
            : <pre className="doc-text">{doc.content}</pre>)}
        </div>
      </div>
    </div>
  );
}
