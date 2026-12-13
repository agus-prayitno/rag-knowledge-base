import { Fragment, useState, useRef, useEffect, type ReactNode } from 'react';
import { API_BASE, busyMessage, retryHintSeconds } from './api.js';
import { readSse } from './sse.js';
import { DocumentDialog, type ViewerState } from './DocumentDialog.js';
import { documentHash, isChunkNumber, parseDocumentHash } from './document-link.js';
import {
  EMPTY_SESSION, applyLoadCleanup, browserStorage, clearConversation, formatIdle, loadChat, saveConversation, saveDraft,
  type ChatMessage, type ChatNotice, type ChatSource,
} from './chat-store.js';
import {
  Send, Loader2, FileText, MessageSquare, Trash2, FilePlus2, BookOpen, Sparkles,
  Tag, Search, X, FolderOpen, AlertTriangle, CalendarDays, RotateCcw, Eye, ChevronDown, ChevronRight,
} from 'lucide-react';
import {
  DEFAULT_SESSION_IDLE_MINUTES, DEFAULT_SESSION_MAX_BYTES, DEFAULT_SESSION_MAX_TURNS, MAX_TURN_ANSWER_CHARS, MAX_TURN_QUESTION_CHARS, MAX_TURN_SOURCE_PATHS,
  INGEST_MAX_CHUNKS_PER_FILE, INGEST_MAX_FILE_BYTES,
  chunkText, describeLimitViolation, describeRange, fileBytesViolation, fileChunksViolation, fitSession, formatDateLabel, isFollowUp, planIngestGroups, utf8ByteLength,
  type ChatSession, type DateKind, type DocumentText, type PublicConfig, type QuestionRange,
} from '@rag/domain';

interface DocumentRow {
  file_id: string;
  source_path: string;
  source_name: string;
  chunk_count: number;
  updated_at: string;
  tag: string | null;
  event_date: string | null;
  date_kind: DateKind | null;
  /** False for a document ingested before its text was stored. */
  has_text?: boolean;
}

type KindChoice = '' | DateKind;

/** One line per selected file while it uploads. */
interface UploadRow {
  name: string;
  status: 'waiting' | 'preparing' | 'embedding' | 'saving' | 'saved' | 'failed';
  chunksTotal: number;
  chunksReady: number;
  chunksReused: number;
  /** `saved`: how many chunks were stored. `failed`: why. */
  chunks?: number;
  message?: string;
  retryable?: boolean;
  /** Highest `attempt` seen in a `retry` event since the last `progress`. */
  retryAttempt?: number;
  retryMax?: number;
  /** The newest wait the server told us about. A `progress` clears a retry wait, but a quota wait stays until `until` (epoch ms) passes, since a later group may still be waiting. */
  wait?: { kind: 'retry' | 'quota' | 'busy'; until: number };
}

const waitSeconds = (until: number, now: number) => Math.max(1, Math.ceil((until - now) / 1000));
const BUSY_MAX_WAIT_SECONDS = 60;
const BUSY_MAX_RESENDS = 3;
const activeWait = (row: UploadRow, now: number) => (row.wait && row.wait.until > now ? row.wait : undefined);

function uploadStatusText(row: UploadRow, now: number): string {
  const wait = activeWait(row, now);
  if (wait?.kind === 'busy' && row.status !== 'failed') return `Server busy, retrying in ${waitSeconds(wait.until, now)}s`;
  switch (row.status) {
    case 'waiting': return 'Waiting';
    case 'preparing': return 'Preparing';
    case 'embedding':
      if (wait?.kind === 'retry') return `Retrying, waiting ${waitSeconds(wait.until, now)}s (attempt ${row.retryAttempt} of ${row.retryMax})`;
      if (wait?.kind === 'quota') return `Waiting for quota, about ${waitSeconds(wait.until, now)}s`;
      return `Embedding ${row.chunksReady} / ${row.chunksTotal}${row.chunksReused > 0 ? ` (${row.chunksReused} reused)` : ''}`;
    case 'saving': return 'Saving';
    case 'saved': return `Saved (${row.chunks} chunks)`;
    case 'failed': return `Failed: ${row.message}`;
  }
}

/** The browser's local calendar date as `YYYY-MM-DD`; "last month" means your month, not the server's. */
function localToday(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;
}

/** Shows which date range the server read from the question, or why none was applied. */
function QuestionRangeNote({ range, busy, onSearchAll }: { range: QuestionRange; busy: boolean; onSearchAll: () => void }) {
  if (range.status === 'applied') {
    return (
      <div className="question-range">
        <span>Range from your question: {range.label}</span>
        <button type="button" className="search-all" disabled={busy} onClick={onSearchAll}>Search all dates</button>
      </div>
    );
  }
  return (
    <p className="question-range">
      {range.status === 'ambiguous'
        ? `I found more than one time phrase (${range.phrases.join(', ')}), so no date range was applied. Set From / To to narrow it.`
        : `I couldn't use the date range "${range.phrase}", so none was applied. Set From / To to narrow it.`}
    </p>
  );
}


const ERROR_TITLES: Record<string, string> = {
  GENERATION_PROVIDER_ERROR: 'AI answer unavailable',
  EMBEDDING_PROVIDER_ERROR: 'Search service unavailable',
  VALIDATION_ERROR: 'Invalid request',
  NOT_FOUND: 'Not found',
  DIMENSION_MISMATCH: 'Index needs rebuilding',
  REPOSITORY_ERROR: 'Database error',
  UNSUPPORTED_MEDIA_TYPE: 'Unsupported file type',
  LIMIT_EXCEEDED: 'Too large',
  INTERNAL_ERROR: 'Something went wrong',
  FOLLOW_UP_NOT_REWRITTEN: 'Follow up not rewritten',
  SESSION_NOT_SUMMARIZED: 'Earlier messages not summarized',
};

const SUMMARIZED_NOTE = 'Earlier messages summarized to keep this conversation small.';
const DROPPED_NOTE = 'Oldest messages dropped from memory to stay under the size limit.';
const expiredLoadLine = () => `Your previous conversation expired after ${formatIdle(DEFAULT_SESSION_IDLE_MINUTES)} with no activity.`;
const expiredSendNote = (minutes: number) => `Your previous conversation expired after ${formatIdle(minutes)} with no activity, so this question starts fresh.`;
const DRAFT_SAVE_MS = 500;

async function callApi<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(`${API_BASE}/${path}`, { ...init, headers: { 'Content-Type': 'application/json', ...init?.headers } });
  const body = await res.json().catch(() => null);
  if (!res.ok) {
    const envelope = (body as { error?: { code?: string; message?: string } })?.error;
    const err = new Error(
      envelope?.message ?? `Request failed (${res.status}). Please try again shortly.`,
    );
    (err as Error & { code?: string }).code = envelope?.code;
    throw err;
  }
  return body as T;
}

/** Tag pill shown on each row; click it to open the tag editor. */
function TagPill({ doc, onEdit }: { doc: DocumentRow; onEdit: () => void }) {
  return (
    <button
      onClick={(e) => { e.stopPropagation(); onEdit(); }}
      className={`inline-flex items-center gap-1 mt-1 px-1.5 py-0.5 rounded text-[11px] font-medium transition-colors ${
        doc.tag
          ? 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
          : 'bg-stone-100 text-stone-400 hover:bg-stone-200 hover:text-stone-500'
      }`}
      title={doc.tag ? `Change tag "${doc.tag}"` : 'Set a tag'}
    >
      <Tag size={10} />
      {doc.tag ?? 'untagged'}
    </button>
  );
}

/** Inline editor to set or change a document's tag. */
function TagEditor({
  doc, saving, onSave, onCancel,
}: {
  doc: DocumentRow;
  saving: boolean;
  onSave: (tag: string | null) => void;
  onCancel: () => void;
}) {
  const [value, setValue] = useState(doc.tag ?? '');
  const inputRef = useRef<HTMLInputElement>(null);
  useEffect(() => inputRef.current?.focus(), []);

  return (
    <form
      className="flex items-center gap-1.5 mt-1"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(value.trim() || null);
      }}
    >
      <input
        ref={inputRef}
        value={value}
        onChange={(e) => setValue(e.target.value.toLowerCase())}
        onKeyDown={(e) => e.key === 'Escape' && onCancel()}
        placeholder="tag name"
        className="w-28 px-2 py-0.5 rounded border border-emerald-300 text-[11px] focus:outline-none focus:ring-1 focus:ring-emerald-600"
      />
      <button
        type="submit"
        disabled={saving}
        className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40"
      >
        {saving ? '...' : 'Save'}
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="text-[11px] px-1.5 py-0.5 rounded text-stone-500 hover:bg-stone-100"
      >
        Cancel
      </button>
    </form>
  );
}

/** Pill showing a document's date label; click it to open the date editor. */
function DatePill({ doc, onEdit }: { doc: DocumentRow; onEdit: () => void }) {
  return (
    <button
      onClick={onEdit}
      className="date-pill inline-flex items-center gap-1 mt-1 px-2 py-0.5 rounded-full text-[11px] bg-stone-100 text-stone-500 hover:bg-stone-200"
      title={doc.event_date ? 'Change date' : 'Set a date'}
    >
      <CalendarDays size={10} />
      {doc.event_date ? formatDateLabel(doc.event_date, doc.date_kind) : 'no date'}
    </button>
  );
}

/** Inline editor to set, change or clear a document's date. Always sends both fields. */
function DateEditor({
  doc, saving, onSave, onCancel,
}: {
  doc: DocumentRow;
  saving: boolean;
  onSave: (eventDate: string | null, dateKind: DateKind | null) => void;
  onCancel: () => void;
}) {
  const [date, setDate] = useState(doc.event_date ?? '');
  const [kind, setKind] = useState<KindChoice>(doc.date_kind ?? '');
  return (
    <form
      className="date-row"
      onSubmit={(e) => {
        e.preventDefault();
        onSave(date || null, date ? kind || null : null);
      }}
    >
      <input type="date" aria-label={`Date for ${doc.source_name}`} value={date} onChange={(e) => setDate(e.target.value)} onKeyDown={(e) => e.key === 'Escape' && onCancel()} />
      <select aria-label={`Date kind for ${doc.source_name}`} value={date ? kind : ''} disabled={!date} onChange={(e) => setKind(e.target.value as KindChoice)}>
        <option value="">No kind</option>
        <option value="closed">Closed</option>
        <option value="occurred">Occurred</option>
      </select>
      <button type="submit" disabled={saving} className="text-[11px] px-1.5 py-0.5 rounded bg-emerald-700 text-white hover:bg-emerald-800 disabled:opacity-40">
        {saving ? '...' : 'Save'}
      </button>
      <button type="button" onClick={onCancel} className="text-[11px] px-1.5 py-0.5 rounded text-stone-500 hover:bg-stone-100">Cancel</button>
    </form>
  );
}

const JIRA_TICKET_PATTERN = /\b([A-Z][A-Z0-9]+)-(\d+)\b/g;

/** Render an assistant answer, turning bare Jira ticket IDs into clickable links. */
function AssistantAnswer({ text, jiraBaseUrl }: { text: string; jiraBaseUrl: string | null }) {
  if (!jiraBaseUrl) return <>{text}</>;
  const nodes: ReactNode[] = [];
  let lastIndex = 0;
  let match: RegExpExecArray | null;
  JIRA_TICKET_PATTERN.lastIndex = 0;
  let key = 0;
  while ((match = JIRA_TICKET_PATTERN.exec(text)) !== null) {
    if (match.index > lastIndex) {
      nodes.push(text.slice(lastIndex, match.index));
    }
    const ticket = match[0];
    nodes.push(
      <a
        key={`jira-${key++}`}
        href={`${jiraBaseUrl}/${ticket}`}
        target="_blank"
        rel="noopener noreferrer"
        className="text-emerald-700 underline underline-offset-2 hover:text-emerald-900"
      >
        {ticket}
      </a>,
    );
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < text.length) {
    nodes.push(text.slice(lastIndex));
  }
  return <>{nodes}</>;
}

/** Amber warning strip inside an assistant bubble explaining a degraded answer. */
function ChatNoticeBanner({ notice }: { notice: ChatNotice }) {
  const [showReason, setShowReason] = useState(false);
  return (
    <div className="mt-3 rounded-lg bg-amber-50 border border-amber-200 px-3 py-2 text-amber-800">
      <p className="text-xs font-medium flex items-center gap-1.5">
        <AlertTriangle size={12} className="shrink-0" />
        {ERROR_TITLES[notice.code] ?? 'Heads up'}
      </p>
      <p className="text-xs mt-1 leading-relaxed">{notice.message}</p>
      {notice.reason && (
        <div className="mt-1.5">
          <button
            onClick={() => setShowReason((v) => !v)}
            className="text-[11px] font-medium text-amber-700 hover:text-amber-900 underline underline-offset-2"
          >
            {showReason ? 'Hide technical details' : 'Show technical details'}
          </button>
          {showReason && (
            <pre className="mt-1.5 text-[10px] leading-snug bg-amber-100/70 rounded p-2 overflow-x-auto whitespace-pre-wrap break-words max-h-32 overflow-y-auto">
              {notice.reason}
            </pre>
          )}
        </div>
      )}
    </div>
  );
}

export default function App() {
  const [documents, setDocuments] = useState<DocumentRow[]>([]);
  // One read of the saved copy seeds the whole conversation; `loadChat` never writes, so a StrictMode double call is harmless.
  const [initial] = useState(() => loadChat(browserStorage(), Date.now(), DEFAULT_SESSION_IDLE_MINUTES * 60000));
  const [messages, setMessages] = useState<ChatMessage[]>(initial.messages);
  const [question, setQuestion] = useState(initial.draft);
  const [chatLoading, setChatLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [health, setHealth] = useState<{ embeddingConfigured: boolean } | null>(null);
  const [jiraBaseUrl, setJiraBaseUrl] = useState<string | null>(null);
  const [activeTag, setActiveTag] = useState<string | null>(null); // null = all, 'untagged' = untagged
  const [tagsOpen, setTagsOpen] = useState(false); // chips start hidden on every load, never saved
  const [search, setSearch] = useState('');
  const [editingId, setEditingId] = useState<string | null>(null);
  const [savingTag, setSavingTag] = useState(false);
  const [uploading, setUploading] = useState(false);
  const [uploadRows, setUploadRows] = useState<UploadRow[]>([]);
  const [uploadNotice, setUploadNotice] = useState('');
  const ingestAbortRef = useRef<AbortController | null>(null);
  // The files and date of the most recent upload, so `Retry failed` can send some of them again.
  const lastUploadRef = useRef<{ files: File[]; date: string; kind: KindChoice }>({ files: [], date: '', kind: '' });
  const [editingDateId, setEditingDateId] = useState<string | null>(null);
  const [savingDate, setSavingDate] = useState(false);
  const [uploadDate, setUploadDate] = useState('');
  const [uploadKind, setUploadKind] = useState<KindChoice>('');
  const [rangeFrom, setRangeFrom] = useState(initial.rangeFrom);
  const [rangeTo, setRangeTo] = useState(initial.rangeTo);
  const rangeInvalid = Boolean(rangeFrom && rangeTo && rangeFrom > rangeTo);
  const [sessionCaps, setSessionCaps] = useState({ maxBytes: DEFAULT_SESSION_MAX_BYTES, maxTurns: DEFAULT_SESSION_MAX_TURNS, idleMinutes: DEFAULT_SESSION_IDLE_MINUTES });
  const [expiredNotice, setExpiredNotice] = useState(initial.expired);
  // The memory lives in a ref (nothing renders it). The messages mirror their ref into state. Every change goes through the helpers below, so a stream end can save what it just produced before React renders it.
  const messagesRef = useRef(initial.messages);
  const sessionRef = useRef(initial.session);
  const applyMessages = (next: (current: ChatMessage[]) => ChatMessage[]) => { messagesRef.current = next(messagesRef.current); setMessages(messagesRef.current); };
  const applySession = (next: (current: ChatSession) => ChatSession) => { sessionRef.current = next(sessionRef.current); };
  // Last send or stream end, in memory. Typing never moves it.
  const activeAtRef = useRef<number | null>(initial.activeAt);
  const cleanedRef = useRef(false);
  // True from `pagehide` until the page is shown again. The browser cancels a running request while the page is left, which would otherwise look like a failed stream and get saved.
  const leavingRef = useRef(false);
  const draftTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const savedDraftRef = useRef({ draft: initial.draft, rangeFrom: initial.rangeFrom, rangeTo: initial.rangeTo });
  const draftValuesRef = useRef(savedDraftRef.current);
  draftValuesRef.current = { draft: question, rangeFrom, rangeTo };
  const chatEndRef = useRef<HTMLDivElement>(null);
  const questionRef = useRef<HTMLInputElement>(null);
  // Reset bumps the epoch; a stream applies changes only while its own epoch is still current.
  const epochRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);

  const refreshDocuments = async () => {
    try {
      const data = await callApi<{ documents: DocumentRow[] }>('documents');
      setDocuments(data.documents);
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to load documents');
    }
  };

  useEffect(() => {
    refreshDocuments();
    callApi<{ embeddingConfigured: boolean }>('health')
      .then(setHealth)
      .catch(() => setHealth(null));
    callApi<PublicConfig>('config')
      .then((config) => {
        setJiraBaseUrl(config.jiraBaseUrl ?? null);
        if (config.chatSession) {
          const idle = config.chatSession.idleMinutes;
          setSessionCaps({ maxBytes: config.chatSession.maxBytes, maxTurns: config.chatSession.maxTurns, idleMinutes: typeof idle === 'number' && Number.isFinite(idle) && idle > 0 ? idle : DEFAULT_SESSION_IDLE_MINUTES });
        }
      })
      .catch(() => setJiraBaseUrl(null));
  }, []);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages, chatLoading]);

  // Tidy the saved copy once (an expired conversation, a damaged key). A ref guards StrictMode's second effect run.
  useEffect(() => {
    if (cleanedRef.current) return;
    cleanedRef.current = true;
    applyLoadCleanup(browserStorage(), initial);
  }, [initial]);

  const cancelDraftSave = () => { if (draftTimerRef.current !== null) { clearTimeout(draftTimerRef.current); draftTimerRef.current = null; } };
  const flushDraft = () => {
    cancelDraftSave();
    const values = draftValuesRef.current;
    const saved = savedDraftRef.current;
    if (values.draft === saved.draft && values.rangeFrom === saved.rangeFrom && values.rangeTo === saved.rangeTo) return;
    saveDraft(browserStorage(), Date.now(), values);
    savedDraftRef.current = values;
  };

  // The unsent question and the From / To fields are saved 500 ms after the last change, or at once when the page is hidden.
  useEffect(() => {
    const saved = savedDraftRef.current;
    if (question === saved.draft && rangeFrom === saved.rangeFrom && rangeTo === saved.rangeTo) return;
    const id = setTimeout(() => { draftTimerRef.current = null; flushDraft(); }, DRAFT_SAVE_MS);
    draftTimerRef.current = id;
    return () => { clearTimeout(id); if (draftTimerRef.current === id) draftTimerRef.current = null; };
  }, [question, rangeFrom, rangeTo]);

  useEffect(() => {
    const onHide = () => { leavingRef.current = true; flushDraft(); };
    const onShow = () => { leavingRef.current = false; };
    window.addEventListener('pagehide', onHide);
    window.addEventListener('pageshow', onShow);
    return () => { window.removeEventListener('pagehide', onHide); window.removeEventListener('pageshow', onShow); };
  }, []);

  const tagCounts = new Map<string, number>();
  for (const doc of documents) {
    const key = doc.tag ?? 'untagged';
    tagCounts.set(key, (tagCounts.get(key) ?? 0) + 1);
  }
  const sortedTags = Array.from(tagCounts.keys()).sort((a, b) => {
    if (a === 'untagged') return 1;
    if (b === 'untagged') return -1;
    return a.localeCompare(b);
  });

  const visibleDocs = documents.filter((doc) => {
    if (activeTag === 'untagged' && doc.tag) return false;
    if (activeTag && activeTag !== 'untagged' && doc.tag !== activeTag) return false;
    if (search) {
      const q = search.toLowerCase();
      if (!doc.source_name.toLowerCase().includes(q) && !doc.source_path.toLowerCase().includes(q)) {
        return false;
      }
    }
    return true;
  });

  // Re-render once a second while a wait is showing, so its countdown moves and an expired quota wait goes away.
  const anyWait = uploadRows.some((row) => row.wait !== undefined);
  const [, setTick] = useState(0);
  useEffect(() => {
    if (!anyWait) return;
    const id = setInterval(() => setTick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, [anyWait]);

  // The document dialog. `viewerEpoch` makes the newest open win, the same way Reset does for chat.
  const [viewer, setViewer] = useState<ViewerState | null>(null);
  const viewerRef = useRef<ViewerState | null>(null);
  const viewerEpoch = useRef(0);
  const openerRef = useRef<HTMLElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement>(null);
  // What the editor inside the dialog reports: unsaved edits or a running save. Close, Back and a new link look here first.
  const editGuardRef = useRef({ dirty: false, saving: false });
  const [discardAsk, setDiscardAsk] = useState<{ proceed: () => void } | null>(null);
  const showViewer = (next: ViewerState | null) => {
    viewerRef.current = next;
    if (!next) { editGuardRef.current = { dirty: false, saving: false }; setDiscardAsk(null); }
    setViewer(next);
  };
  /** Runs `action` now, or after the person chooses Discard when there are unsaved edits. Nothing runs while a save is running. */
  const guarded = (action: () => void) => {
    const { dirty, saving } = editGuardRef.current;
    if (saving) return;
    if (dirty) { setDiscardAsk({ proceed: action }); return; }
    action();
  };
  /** Reads the document for the dialog already showing `path` (or opens it). Only the newest call may change the screen. */
  const loadDocument = (path: string, chunk: number | undefined, passageRequested: boolean) => {
    const epoch = ++viewerEpoch.current;
    showViewer({ path, chunk, passageRequested, phase: 'loading' });
    callApi<DocumentText>(`document?source_path=${encodeURIComponent(path)}`).then(
      (doc) => { if (epoch === viewerEpoch.current) showViewer({ path, chunk, passageRequested, phase: 'ready', doc }); },
      (err: Error & { code?: string }) => {
        if (epoch !== viewerEpoch.current) return;
        showViewer(err.code === 'NOT_FOUND' ? { path, chunk, passageRequested, phase: 'not_found' } : { path, chunk, passageRequested, phase: 'error', message: err.message });
      },
    );
  };
  /** Opens a document from inside the app. One history entry is added, however many documents are opened in a row. */
  // Each history entry the dialog uses carries an increasing `ragSeq`, so a hash change can tell Back (an older entry)
  // from a new entry (a pasted link has none). Seeded from the clock, so entries from before a reload count as older.
  const historySeq = useRef(Date.now());
  const dialogSeq = useRef(0);
  /** Set while stepping back from a pasted link: the link that was declined, asked about once we land. */
  const stepBackPending = useRef<{ link: ReturnType<typeof parseDocumentHash> } | null>(null);
  const nextSeq = () => ++historySeq.current;
  const stampEntry = () => {
    const state = window.history.state;
    if (typeof state?.ragSeq === 'number') return state.ragSeq as number;
    const seq = nextSeq();
    window.history.replaceState({ ...(state ?? {}), ragSeq: seq }, '');
    return seq;
  };
  const openDocument = (path: string, chunk?: number, opener?: HTMLElement | null) => {
    const wanted = isChunkNumber(chunk) ? chunk : undefined;
    if (!viewerRef.current) openerRef.current = opener ?? null;
    const seq = window.history.state?.ragDoc ? nextSeq() : (stampEntry(), nextSeq());
    if (window.history.state?.ragDoc) window.history.replaceState({ ragDoc: true, ragSeq: seq }, '', documentHash(path, wanted));
    else window.history.pushState({ ragDoc: true, ragSeq: seq }, '', documentHash(path, wanted));
    dialogSeq.current = seq;
    loadDocument(path, wanted, wanted !== undefined);
  };
  /** A save went through: show what is stored now (read again) and refresh the library row. The old `chunk` is dropped, since ranges changed. */
  const documentSaved = (reread?: DocumentText) => {
    const current = viewerRef.current;
    if (!current) return;
    window.history.replaceState(window.history.state, '', documentHash(current.path));
    if (reread) { viewerEpoch.current++; showViewer({ path: current.path, passageRequested: false, phase: 'ready', doc: reread }); }
    else loadDocument(current.path, undefined, false);
    void refreshDocuments();
  };
  /** Load latest brought a newer stored copy: its chunk ranges changed, so the old passage and `chunk` are dropped, as after a save. */
  const documentChanged = (doc: DocumentText) => {
    const current = viewerRef.current;
    if (current?.phase !== 'ready') return;
    window.history.replaceState(window.history.state, '', documentHash(current.path));
    showViewer({ path: current.path, passageRequested: false, phase: 'ready', doc });
  };
  const closeDocument = () => {
    if (!viewerRef.current) return;
    viewerEpoch.current++;
    showViewer(null);
    if (window.history.state?.ragDoc) window.history.back();
    else window.history.replaceState(null, '', window.location.pathname + window.location.search);
  };
  /** Asks whether to drop unsaved edits; Discard closes the dialog (no link) or opens the link that was declined. */
  const askDiscard = (link: ReturnType<typeof parseDocumentHash>) => {
    setDiscardAsk({ proceed: () => {
      if (!link) { closeDocument(); return; }
      const passage = link.chunk !== undefined || link.badChunk;
      const seq = nextSeq();
      window.history.replaceState({ ragDoc: true, ragSeq: seq }, '', documentHash(link.path, link.chunk));
      dialogSeq.current = seq;
      loadDocument(link.path, link.chunk, passage);
    } });
  };
  /** The address bar is the truth for a loaded link, Back, and a pasted link in an open tab. */
  const syncFromHash = () => {
    const link = parseDocumentHash(window.location.hash);
    const current = viewerRef.current;
    const guard = editGuardRef.current;
    if (current && (guard.dirty || guard.saving)) {
      const stays = link && link.path === current.path && link.chunk === current.chunk;
      if (stays) {
        // Landed back on the document's entry after a pasted link: only now is it safe to ask.
        const pending = stepBackPending.current;
        stepBackPending.current = null;
        if (pending && !guard.saving) askDiscard(pending.link);
        return;
      }
      // One paste fires both `popstate` and `hashchange`: step back once, and ignore the rest until we land.
      if (stepBackPending.current) return;
      // Back or a pasted link must not drop unsaved edits: show the open document's address again and ask first.
      const here = window.history.state?.ragSeq;
      if (typeof here === 'number' && here < dialogSeq.current) {
        // Back landed on an older entry: put the document's entry on top again, then ask.
        const seq = nextSeq();
        window.history.pushState({ ragDoc: true, ragSeq: seq }, '', documentHash(current.path, current.chunk));
        dialogSeq.current = seq;
        if (!guard.saving) askDiscard(link);
      } else {
        // A pasted link (or Forward) made a newer entry: step back onto the document's own entry, so nothing is
        // left behind it for a later close to land on. The question waits until that step lands (above).
        stepBackPending.current = { link };
        window.history.back();
      }
      return;
    }
    if (!link) { if (current) { viewerEpoch.current++; showViewer(null); } return; }
    // A bad chunk and no chunk both leave `chunk` undefined, so whether a passage was asked for must match too.
    const passageRequested = link.chunk !== undefined || link.badChunk;
    if (current && current.path === link.path && current.chunk === link.chunk && current.passageRequested === passageRequested) return;
    dialogSeq.current = stampEntry();
    loadDocument(link.path, link.chunk, passageRequested);
  };
  useEffect(() => {
    syncFromHash();
    window.addEventListener('popstate', syncFromHash);
    window.addEventListener('hashchange', syncFromHash);
    return () => { window.removeEventListener('popstate', syncFromHash); window.removeEventListener('hashchange', syncFromHash); };
    // The handlers read refs and stable setters only, so one subscription for the page's life is enough.
  }, []);
  // When the dialog closes by any route, focus goes back to what opened it (or the main heading for a loaded link).
  const viewerOpen = viewer !== null;
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !viewerOpen) { (openerRef.current?.isConnected ? openerRef.current : headingRef.current)?.focus(); openerRef.current = null; }
    wasOpen.current = viewerOpen;
  }, [viewerOpen]);

  // Leaving the page cancels a running upload; the server stops embedding when the request closes.
  useEffect(() => () => { ingestAbortRef.current?.abort(); }, []);

  const handleIngest = async (files: FileList | File[] | null, date = uploadDate, kind: KindChoice = uploadKind) => {
    if (!files || files.length === 0 || uploading) return;
    setError(null);
    setUploading(true);
    setUploadNotice('');
    const picked = Array.from(files);
    lastUploadRef.current = { files: picked, date, kind };
    setUploadRows(picked.map((file) => ({ name: file.name, status: 'waiting', chunksTotal: 0, chunksReady: 0, chunksReused: 0 })));
    const controller = new AbortController();
    ingestAbortRef.current = controller;
    // `current` is the global row the server is working on (set by `file_start`); every other event belongs to it.
    let current = -1;
    const change = (index: number, patch: Partial<UploadRow>) => setUploadRows((rows) => rows.map((row, i) => i === index ? { ...row, ...patch } : row));
    const update = (index: number, next: (row: UploadRow) => Partial<UploadRow>) => setUploadRows((rows) => rows.map((row, i) => i === index ? { ...row, ...next(row) } : row));
    let lastLine = '';
    const announce = (text: string) => { lastLine = text; setUploadNotice(text); };
    // The final result of each row of this run, for the end summary (React state cannot be read inside the loop).
    const outcome: ('saved' | 'failed' | undefined)[] = picked.map(() => undefined);
    const settle = (index: number, result: 'saved' | 'failed') => { outcome[index] = result; };
    // Rows with no result yet become Failed; used for a whole request failure and for unexpected errors.
    const failRows = (indices: number[], message: string, retryable: boolean) => {
      const open = indices.filter((index) => outcome[index] === undefined);
      open.forEach((index) => settle(index, 'failed'));
      setUploadRows((rows) => rows.map((row, i) => open.includes(i) ? { ...row, status: 'failed', message, retryable } : row));
    };
    try {
      // Check every file before sending: size and chunk count, measured on the decoded text like the server does.
      const sendable: { index: number; bytes: number; request: Record<string, unknown> }[] = [];
      const checkLines: string[] = [];
      for (const [index, file] of picked.entries()) {
        const content = await file.text();
        const violation = fileBytesViolation(content) ?? fileChunksViolation(chunkText(content).chunkCount);
        if (violation) {
          const message = describeLimitViolation(violation);
          settle(index, 'failed');
          change(index, { status: 'failed', message, retryable: false });
          checkLines.push(`${file.name}: failed. ${message}`);
        } else {
          // An empty date sends neither field, so re uploads keep their stored dates.
          sendable.push({ index, bytes: utf8ByteLength(content), request: {
            content, source_path: file.name, source_name: file.name,
            ...(date ? { event_date: date, date_kind: kind || null } : {}),
          } });
        }
        await new Promise((resolve) => setTimeout(resolve, 0));
        if (controller.signal.aborted) return;
      }
      if (checkLines.length > 0) announce(checkLines.join(' '));

      const groups = planIngestGroups(sendable.map((item) => item.bytes)).map((group) => group.map((i) => sendable[i]!));
      for (const [groupNumber, group] of groups.entries()) {
        if (controller.signal.aborted) return;
        const globals = group.map((item) => item.index);
        let finished = false;
        try {
          let res: Response;
          for (let resends = 0; ; resends += 1) {
            res = await fetch(`${API_BASE}/ingest/stream`, { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ files: group.map((item) => item.request) }) });
            if (res.status !== 429) break;
            // Busy or over the budget: wait the hint (at most a minute), then send the same part again, a few times at most.
            const seconds = Math.min(await retryHintSeconds(res), BUSY_MAX_WAIT_SECONDS);
            if (resends >= BUSY_MAX_RESENDS) throw Object.assign(new Error('Server busy. Try again shortly.'), { http: true, status: 429 });
            const until = Date.now() + seconds * 1000;
            globals.forEach((index) => change(index, { wait: { kind: 'busy', until } }));
            await new Promise<void>((resolve) => {
              const done = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', done); resolve(); };
              const timer = setTimeout(done, seconds * 1000);
              controller.signal.addEventListener('abort', done, { once: true });
            });
            if (controller.signal.aborted) return;
            globals.forEach((index) => change(index, { wait: undefined }));
          }
          if (!res.ok || !res.body) {
            const envelope = (await res.json().catch(() => null) as { error?: { message?: string } } | null)?.error;
            const fallback = res.status === 413 ? 'Request too large for the server.' : `Request failed (${res.status}). Please try again shortly.`;
            throw Object.assign(new Error(envelope?.message ?? fallback), { http: true, status: res.status });
          }
          await readSse(res.body, (kind, data) => {
            if (kind === 'file_start') { current = globals[data.index]!; change(current, { status: 'preparing' }); }
            if (kind === 'progress') {
              const ready = data.chunks_ready >= data.chunks_total;
              update(current, (row) => ({
                wait: !ready && row.wait?.kind === 'quota' && row.wait.until > Date.now() ? row.wait : undefined, status: ready ? 'saving' : 'embedding', chunksTotal: data.chunks_total, chunksReady: data.chunks_ready, chunksReused: data.chunks_reused, retryAttempt: 0 }));
            }
            if (kind === 'retry') {
              update(current, (row) => ({ status: 'embedding', retryAttempt: Math.max(row.retryAttempt ?? 0, data.attempt), retryMax: data.max_attempts, wait: { kind: 'retry', until: Date.now() + data.wait_ms } }));
            }
            if (kind === 'quota_wait') change(current, { status: 'embedding', wait: { kind: 'quota', until: Date.now() + data.wait_ms } });
            if (kind === 'file_done') { settle(current, 'saved'); change(current, { status: 'saved', chunks: data.chunk_count }); announce(`${data.source_path}: saved, ${data.chunk_count} chunks`); }
            if (kind === 'file_failed') { settle(current, 'failed'); change(current, { status: 'failed', message: data.error, retryable: data.retryable }); announce(`${data.source_path}: failed. ${data.error}`); }
            if (kind === 'error') throw Object.assign(new Error(data.message), { server: true });
            if (kind === 'done') finished = true;
          });
          if (!finished) throw new Error('connection lost');
        } catch (err) {
          // Leaving the page aborts the request; there is nobody left to tell.
          if (controller.signal.aborted) return;
          // Only an HTTP answer or a server `error` event carries a message worth showing; a read or network failure is a lost connection.
          const { http, server, status } = err as { http?: boolean; server?: boolean; status?: number };
          const reason = (http || server) && err instanceof Error ? err.message : 'connection lost';
          // A file the server already finished stays as it is; the rest of this group could not be confirmed.
          failRows(globals, reason, !http || status === 429 || (status ?? 0) >= 500);
          // Nothing after a failed part is sent; those files can be retried.
          failRows(groups.slice(groupNumber + 1).flat().map((item) => item.index), 'Not sent: an earlier part failed.', true);
          if (http) setError(reason);
          break;
        }
      }
      if (!controller.signal.aborted) announce(`${lastLine ? `${lastLine} ` : ''}${outcome.filter((result) => result === 'saved').length} saved, ${outcome.filter((result) => result === 'failed').length} failed`);
    } catch (err) {
      // An unexpected failure (for example a file that cannot be read) before or between parts.
      if (controller.signal.aborted) return;
      failRows(picked.map((_, index) => index), err instanceof Error && err.message ? err.message : 'connection lost', true);
    } finally {
      if (!controller.signal.aborted) {
        if (ingestAbortRef.current === controller) ingestAbortRef.current = null;
        setUploading(false);
        await refreshDocuments();
      }
    }
  };

  const retryFailed = () => {
    const { files, date, kind } = lastUploadRef.current;
    // Rows and files are in the same order; send again only the failures that may succeed next time.
    const again = files.filter((_, index) => uploadRows[index]?.status === 'failed' && uploadRows[index]?.retryable);
    void handleIngest(again, date, kind);
  };

  const handleDelete = async (doc: DocumentRow) => {
    setError(null);
    try {
      await callApi('delete', { method: 'POST', body: JSON.stringify({ source_path: doc.source_path }) });
      await refreshDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Delete failed');
    }
  };

  const handleSaveTag = async (doc: DocumentRow, tag: string | null) => {
    setSavingTag(true);
    try {
      await callApi('tag', {
        method: 'POST',
        body: JSON.stringify({ source_path: doc.source_path, tag }),
      });
      setEditingId(null);
      await refreshDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to set tag');
    } finally {
      setSavingTag(false);
    }
  };

  const handleSaveDate = async (doc: DocumentRow, eventDate: string | null, dateKind: DateKind | null) => {
    setSavingDate(true);
    try {
      await callApi('date', {
        method: 'POST',
        body: JSON.stringify({ source_path: doc.source_path, event_date: eventDate, date_kind: dateKind }),
      });
      setEditingDateId(null);
      await refreshDocuments();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Failed to set date');
    } finally {
      setSavingDate(false);
    }
  };

  /** Starts a clean conversation: stops any stream, forgets messages and memory, and puts focus in the question box. */
  const handleReset = () => {
    epochRef.current += 1;
    abortRef.current?.abort();
    abortRef.current = null;
    applyMessages(() => []);
    applySession(() => EMPTY_SESSION);
    setQuestion('');
    setExpiredNotice(false);
    // The saved copy loses the messages, memory and draft but keeps From / To, like the screen.
    cancelDraftSave();
    const storage = browserStorage();
    const now = Date.now();
    clearConversation(storage, now);
    saveDraft(storage, now, { draft: '', rangeFrom, rangeTo });
    savedDraftRef.current = { draft: '', rangeFrom, rangeTo };
    setChatLoading(false);
    setError(null);
    questionRef.current?.focus();
  };

  /** `again` re-asks an earlier search question with no date range at all (the "Search all dates" button). */
  const handleChat = async (again?: string) => {
    const allDates = again !== undefined;
    const q = (again ?? question).trim();
    if (!q || chatLoading || (!allDates && rangeInvalid)) return;
    const range = { ...(rangeFrom ? { from: rangeFrom } : {}), ...(rangeTo ? { to: rangeTo } : {}) };
    const hasRange = !allDates && Boolean(rangeFrom || rangeTo);
    const stamp = `${Date.now()}-${Math.random()}`;
    const assistantId = `assistant-${stamp}`;
    const userId = `user-${stamp}`;
    // Keep memory inside the caps before sending; the fitted copy replaces the stored one, so a drop happens once.
    // A conversation idle past the limit starts fresh, as a first question, without touching From / To or the question being sent.
    const now = Date.now();
    const expired = messagesRef.current.length > 0 && activeAtRef.current !== null && now - activeAtRef.current > sessionCaps.idleMinutes * 60000;
    const fitted = fitSession(expired ? EMPTY_SESSION : sessionRef.current, sessionCaps.maxBytes, sessionCaps.maxTurns);
    const sent = fitted.session;
    if (expired || fitted.dropped > 0 || fitted.droppedSummary) applySession(() => sent);
    const notes = expired ? [expiredSendNote(sessionCaps.idleMinutes)] : fitted.dropped > 0 || fitted.droppedSummary ? [DROPPED_NOTE] : undefined;
    activeAtRef.current = now;
    setExpiredNotice(false);
    const epoch = epochRef.current;
    const live = () => epochRef.current === epoch;
    const controller = new AbortController();
    abortRef.current = controller;
    if (!allDates) {
      // The box is cleared, so save the empty draft now; an older timer must never write the sent text back.
      setQuestion('');
      cancelDraftSave();
      saveDraft(browserStorage(), now, { draft: '', rangeFrom, rangeTo });
      savedDraftRef.current = { draft: '', rangeFrom, rangeTo };
    }
    const pair: ChatMessage[] = [{ id: userId, role: 'user' as const, text: q, notices: [], ...(notes ? { notes } : {}), ...(allDates ? { allDates: true } : {}), ...(hasRange ? { range: describeRange(range) } : {}) }, { id: assistantId, role: 'assistant' as const, text: '', notices: [], question: q }];
    applyMessages((m) => expired ? pair : [...m, ...pair]);
    setChatLoading(true);
    const update = (change: Partial<ChatMessage>) => { if (live()) applyMessages((m) => m.map((x) => x.id === assistantId ? { ...x, ...change } : x)); };
    const addNotice = (notice: ChatNotice) => { if (live()) applyMessages((m) => m.map((x) => x.id === assistantId ? { ...x, notices: [...x.notices, notice] } : x)); };
    let answer = ''; let searchQuestion = q; let sourcePaths: string[] = [];
    try {
      const body = { question: q, today: localToday(), ...(isFollowUp(sent) ? { session: sent } : {}), ...(allDates ? { infer_range: false } : { ...(rangeFrom ? { date_from: rangeFrom } : {}), ...(rangeTo ? { date_to: rangeTo } : {}) }) };
      const res = await fetch(`${API_BASE}/chat`, { method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
      if (res.status === 429) throw Object.assign(new Error('rate limited'), { busySeconds: await retryHintSeconds(res) });
      if (!res.ok || !res.body) throw new Error(`Chat request failed (${res.status})`);
      let completed = false;
      await readSse(res.body, (kind, data) => {
        if (!live()) return false;
        if (kind === 'session') {
          searchQuestion = data.search_question;
          update({ searchQuestion: data.search_question });
          if (typeof data.summary === 'string') {
            const folded = Number(data.folded_turns) || 0;
            applySession((s) => ({ summary: data.summary, turns: s.turns.slice(folded) }));
            applyMessages((m) => m.map((x) => x.id === userId ? { ...x, notes: [...(x.notes ?? []), SUMMARIZED_NOTE] } : x));
          }
        }
        if (kind === 'sources') { sourcePaths = [...new Set((data.sources as ChatSource[]).map((x) => x.source_path).filter((x): x is string => Boolean(x)))].slice(0, MAX_TURN_SOURCE_PATHS); update({ sources: data.sources, ...(data.question_range ? { questionRange: data.question_range } : {}) }); }
        if (kind === 'token') { answer += data.text; applyMessages((m) => m.map((x) => x.id === assistantId ? { ...x, text: x.text + data.text } : x)); }
        if (kind === 'notice') addNotice(data);
        if (kind === 'done') completed = true;
        if (kind === 'error') { const error = Object.assign(new Error(data.message), { code: data.code }); throw error; }
      });
      if (!live()) return;
      if (!completed) throw new Error('Chat stream ended before completion.');
      // Only a finished answer (fallback included) joins memory.
      const turn = { question: searchQuestion.slice(0, MAX_TURN_QUESTION_CHARS), answer: answer.slice(0, MAX_TURN_ANSWER_CHARS), source_paths: sourcePaths };
      applySession((s) => ({ ...s, turns: [...s.turns, turn] }));
      setError(null);
    } catch (err) {
      if (!live()) return; // a Reset stopped this stream; its AbortError is not an error
      const e = err as Error & { code?: string; busySeconds?: number };
      if (e.busySeconds !== undefined) {
        // Refused before any answer: say so in the bubble, give the question back if the box is still empty, and keep it out of memory.
        applyMessages((m) => m.map((message) => message.id === assistantId ? { ...message, text: busyMessage(e.busySeconds!) } : message));
        // "Search all dates" never cleared the box, so it has nothing to give back.
        if (!allDates && questionRef.current?.value === '') setQuestion(q);
        setError(null); // an older failure banner must not sit next to the busy bubble
        return;
      }
      applyMessages((m) => m.map((message) => message.id === assistantId ? {
        ...message,
        text: message.text || 'Sorry, I could not answer that right now. Please try again in a moment — if the problem persists, the service may be temporarily unavailable.',
        notices: [...message.notices, {
          code: (e.code ?? 'INTERNAL_ERROR') as ChatNotice['code'],
          message: 'The request to the knowledge base failed.',
          reason: e.message,
        }],
      } : message));
    } finally {
      if (live()) {
        setChatLoading(false);
        if (abortRef.current === controller) abortRef.current = null;
        // Only a stream that ended (done, error, or lost connection) is saved; a reload mid answer keeps the conversation as it was before.
        // A request cancelled because the page is being left is not an ending, so it saves nothing.
        if (!leavingRef.current) {
          const endedAt = Date.now();
          activeAtRef.current = endedAt;
          saveConversation(browserStorage(), endedAt, { messages: messagesRef.current, session: sessionRef.current, activeAt: endedAt });
        }
      }
    }
  };

  return (
    <div className="min-h-screen bg-stone-50 text-stone-900">
      <header className="border-b border-stone-200 bg-white/80 backdrop-blur sticky top-0 z-10">
        <div className="max-w-6xl mx-auto px-6 py-4 flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-emerald-700 text-white flex items-center justify-center">
            <BookOpen size={18} />
          </div>
          <div>
            <h1 ref={headingRef} tabIndex={-1} className="text-lg font-semibold tracking-tight">RAG Knowledge Base</h1>
            <p className="text-xs text-stone-500">Ingest markdown or text, then ask questions</p>
          </div>
          <div className="ml-auto flex items-center gap-2 text-xs">
            <span
              className={`inline-flex items-center gap-1.5 px-2.5 py-1 rounded-full font-medium ${
                health?.embeddingConfigured
                  ? 'bg-emerald-50 text-emerald-700'
                  : 'bg-amber-50 text-amber-700'
              }`}
            >
              <span
                className={`w-1.5 h-1.5 rounded-full ${
                  health?.embeddingConfigured ? 'bg-emerald-500' : 'bg-amber-500'
                }`}
              />
              {health?.embeddingConfigured ? 'Embeddings ready' : 'Embedding key not set'}
            </span>
          </div>
        </div>
      </header>

      <main className="max-w-6xl mx-auto px-6 py-8 grid grid-cols-1 lg:grid-cols-[380px_1fr] gap-8">
        <section className="space-y-6">
          <div className="bg-white rounded-xl border border-stone-200 shadow-sm overflow-hidden">
            <div className="px-5 py-4 border-b border-stone-100 flex items-center gap-2">
              <FileText size={16} className="text-emerald-700" />
              <h2 className="font-semibold text-sm">Documents</h2>
              <span className="ml-auto text-xs text-stone-400">{documents.length} indexed</span>
            </div>

            <div className="px-5 py-4 border-b border-stone-100 space-y-3">
              <label className={`flex items-center justify-center gap-2 w-full px-4 py-3 rounded-lg border-2 border-dashed text-sm transition-colors ${uploading ? 'border-emerald-300 bg-emerald-50 text-emerald-800 cursor-not-allowed' : 'border-stone-300 text-stone-600 cursor-pointer hover:border-emerald-600 hover:text-emerald-700'}`}>
                {uploading ? <Loader2 size={16} className="animate-spin" /> : <FilePlus2 size={16} />}
                {uploading ? 'Uploading, you can leave this tab open' : 'Upload .md or .txt files'}
                <input
                  type="file"
                  multiple
                  accept=".md,.markdown,.txt,.text"
                  className="hidden"
                  disabled={uploading}
                  onChange={(e) => {
                    handleIngest(e.target.files);
                    e.target.value = '';
                  }}
                />
              </label>
              <p className="field-note">{`Up to ${INGEST_MAX_FILE_BYTES / 1_048_576} MiB and ${INGEST_MAX_CHUNKS_PER_FILE.toLocaleString('en-US')} chunks per file. Large selections are sent in parts.`}</p>
              {uploadRows.length > 0 && (
                <ul className="upload-rows" aria-label="Upload progress">
                  {uploadRows.map((row, index) => (
                    <li key={`${index}-${row.name}`} className="upload-row" data-status={row.status}>
                      <span className="upload-name">{row.name}</span>
                      <span className="upload-status">{uploadStatusText(row, Date.now())}</span>
                      {row.status === 'embedding' && <progress aria-label={`Embedding ${row.name}`} max={row.chunksTotal} value={row.chunksReady} />}
                      {row.status === 'failed' && row.retryable && <span className="upload-hint">Retry may help</span>}
                    </li>
                  ))}
                </ul>
              )}
              {uploadRows.some((row) => row.status === 'failed' && row.retryable) && (
                <button type="button" className="retry-failed" disabled={uploading} onClick={retryFailed}>Retry failed</button>
              )}
              <div className="sr-only" role="status" aria-live="polite">{uploadNotice}</div>
              <div className="date-row">
                <input type="date" aria-label="Upload date" value={uploadDate} onChange={(e) => setUploadDate(e.target.value)} />
                <select aria-label="Upload date kind" value={uploadDate ? uploadKind : ''} disabled={!uploadDate} onChange={(e) => setUploadKind(e.target.value as KindChoice)}>
                  <option value="">No kind</option>
                  <option value="closed">Closed</option>
                  <option value="occurred">Occurred</option>
                </select>
              </div>
              <p className="field-note">Optional date for every file in this upload: when a ticket closed or an incident occurred.</p>
              <div className="relative">
                <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-stone-400" />
                <input
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                  placeholder="Filter by name or path..."
                  className="w-full pl-8 pr-8 py-2 rounded-lg border border-stone-300 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-transparent"
                />
                {search && (
                  <button
                    onClick={() => setSearch('')}
                    className="absolute right-2 top-1/2 -translate-y-1/2 p-1 rounded text-stone-400 hover:text-stone-600"
                    title="Clear filter"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            </div>

            {sortedTags.length > 0 && (
              <div className="border-b border-stone-100">
                <button
                  type="button"
                  className="tags-toggle"
                  aria-expanded={tagsOpen}
                  aria-controls="tag-chips"
                  onClick={() => setTagsOpen((open) => !open)}
                >
                  {tagsOpen ? <ChevronDown size={14} /> : <ChevronRight size={14} />}
                  {tagsOpen ? 'Hide tags' : activeTag ? `Show tags (${activeTag})` : 'Show tags'}
                </button>
                {tagsOpen && (
              <div id="tag-chips" className="px-5 pb-3 flex flex-wrap gap-1.5">
                <button
                  onClick={() => setActiveTag(null)}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                    activeTag === null
                      ? 'bg-stone-900 text-white'
                      : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                  }`}
                >
                  All <span className="opacity-60">{documents.length}</span>
                </button>
                {sortedTags.map((tag) => (
                  <button
                    key={tag}
                    onClick={() => setActiveTag(activeTag === tag ? null : tag)}
                    className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-full text-xs font-medium transition-colors ${
                      activeTag === tag
                        ? tag === 'untagged'
                          ? 'bg-stone-900 text-white'
                          : 'bg-emerald-700 text-white'
                        : tag === 'untagged'
                          ? 'bg-stone-100 text-stone-500 hover:bg-stone-200'
                          : 'bg-emerald-50 text-emerald-700 hover:bg-emerald-100'
                    }`}
                  >
                    {tag === 'untagged' ? <FolderOpen size={11} /> : <Tag size={11} />}
                    {tag} <span className="opacity-60">{tagCounts.get(tag)}</span>
                  </button>
                ))}
              </div>
                )}
              </div>
            )}

            <ul className="divide-y divide-stone-100 max-h-[420px] overflow-y-auto">
              {visibleDocs.length === 0 && (
                <li className="px-5 py-8 text-center text-sm text-stone-400">
                  {documents.length === 0
                    ? 'No documents yet. Upload a markdown file to get started.'
                    : 'No documents match the current filter.'}
                </li>
              )}
              {visibleDocs.map((doc) => (
                <li key={doc.file_id} className="px-5 py-3 flex items-start gap-3 hover:bg-stone-50 transition-colors group">
                  <FileText size={15} className="text-stone-400 mt-0.5 shrink-0" />
                  <div className="min-w-0 flex-1">
                    <p className="text-sm font-medium truncate">{doc.source_name}</p>
                    <p className="text-xs text-stone-400">
                      {doc.chunk_count} chunks · {new Date(doc.updated_at).toLocaleDateString()}
                    </p>
                    {doc.has_text === false && <p className="doc-reingest">Re ingest to view</p>}
                    {editingId === doc.file_id ? (
                      <TagEditor
                        doc={doc}
                        saving={savingTag}
                        onSave={(tag) => handleSaveTag(doc, tag)}
                        onCancel={() => setEditingId(null)}
                      />
                    ) : (
                      <TagPill doc={doc} onEdit={() => setEditingId(doc.file_id)} />
                    )}
                    {editingDateId === doc.file_id ? (
                      <DateEditor doc={doc} saving={savingDate} onSave={(date, kind) => handleSaveDate(doc, date, kind)} onCancel={() => setEditingDateId(null)} />
                    ) : (
                      <DatePill doc={doc} onEdit={() => setEditingDateId(doc.file_id)} />
                    )}
                  </div>
                  <button type="button" className="doc-view" aria-label={`View ${doc.source_name}`} title={`View ${doc.source_name}`} onClick={(e) => openDocument(doc.source_path, undefined, e.currentTarget)}>
                    <Eye size={14} />
                  </button>
                  <button
                    onClick={() => handleDelete(doc)}
                    className="opacity-0 group-hover:opacity-100 p-1.5 rounded-md text-stone-400 hover:text-red-600 hover:bg-red-50 transition-all"
                    title={`Delete ${doc.source_name}`}
                  >
                    <Trash2 size={14} />
                  </button>
                </li>
              ))}
            </ul>
          </div>

          {error && (
            <div className="rounded-lg bg-red-50 border border-red-200 text-red-700 text-sm px-4 py-3 whitespace-pre-line">
              {error}
            </div>
          )}
        </section>

        <section className="bg-white rounded-xl border border-stone-200 shadow-sm flex flex-col h-[640px]">
          <div className="px-5 py-4 border-b border-stone-100 flex items-center gap-2">
            <MessageSquare size={16} className="text-emerald-700" />
            <h2 className="font-semibold text-sm">Ask your knowledge base</h2>
            {messages.length > 0 && (
              <button type="button" className="reset-chat" onClick={handleReset}>
                <RotateCcw size={12} /> Reset conversation
              </button>
            )}
          </div>

          <div className="flex-1 overflow-y-auto px-5 py-4 space-y-4">
            {messages.length === 0 && (
              <div className="h-full flex flex-col items-center justify-center text-center gap-3 text-stone-400">
                <Sparkles size={28} />
                <p className="text-sm max-w-xs">
                  Ingest some documents, then ask a question. Answers are grounded in the most
                  similar chunks of your indexed files.
                </p>
                {expiredNotice && <p role="note" className="field-note">{expiredLoadLine()}</p>}
              </div>
            )}
            {messages.map((m, i) => (
              <Fragment key={i}>
              {m.notes?.map((note) => <div key={note} role="note" className="session-note"><span>{note}</span></div>)}
              <div className={`flex ${m.role === 'user' ? 'justify-end' : 'justify-start'}`}>
                <div
                  className={`max-w-[80%] rounded-2xl px-4 py-3 text-sm leading-relaxed whitespace-pre-wrap ${
                    m.role === 'user'
                      ? 'bg-emerald-700 text-white rounded-br-md'
                      : 'bg-stone-100 text-stone-800 rounded-bl-md'
                  }`}
                >
                  {m.role === 'assistant' ? <AssistantAnswer text={m.text} jiraBaseUrl={jiraBaseUrl} /> : m.text}
                  {m.role === 'assistant' && m.searchQuestion && m.question && m.searchQuestion.trim() !== m.question.trim() && <p className="question-range">Searched as: {m.searchQuestion}</p>}
                  {m.range && <div className="range-note">Range: {m.range}</div>}
                  {m.allDates && <div className="range-note">Range: all dates</div>}
                  {m.questionRange && <QuestionRangeNote range={m.questionRange} busy={chatLoading} onSearchAll={() => { const again = m.searchQuestion ?? m.question; if (again) void handleChat(again); }} />}
                  {m.notices.map((notice, k) => <ChatNoticeBanner key={k} notice={notice} />)}
                  {m.sources && m.sources.length > 0 && (
                    <div className="mt-3 pt-3 border-t border-stone-300/50 space-y-1">
                      {m.sources.map((s, j) => (
                        <p key={j} className="text-[11px] text-stone-500 truncate">
                          {s.source_path
                            ? <button type="button" className="source-link" title={s.source_path} onClick={(e) => openDocument(s.source_path!, s.chunk_index, e.currentTarget)}>{s.source_path.split('/').at(-1) || s.source_path}</button>
                            : 'source'} chunk #{s.chunk_index} · {(s.similarity * 100).toFixed(0)}% match{s.event_date ? ` · ${formatDateLabel(s.event_date, s.date_kind)}` : ''}
                        </p>
                      ))}
                    </div>
                  )}
                </div>
              </div>
              </Fragment>
            ))}
            {chatLoading && (
              <div className="flex justify-start">
                <div className="bg-stone-100 rounded-2xl rounded-bl-md px-4 py-3">
                  <Loader2 size={16} className="animate-spin text-stone-400" />
                </div>
              </div>
            )}
            <div ref={chatEndRef} />
          </div>

          <div className="px-5 py-4 border-t border-stone-100">
            <div className="date-row range-row">
              <input type="date" aria-label="From date" value={rangeFrom} onChange={(e) => setRangeFrom(e.target.value)} />
              <input type="date" aria-label="To date" value={rangeTo} onChange={(e) => setRangeTo(e.target.value)} />
              <button type="button" className="clear-range" disabled={!rangeFrom && !rangeTo} onClick={() => { setRangeFrom(''); setRangeTo(''); }}>
                Clear range
              </button>
            </div>
            {rangeInvalid && <p role="alert" className="field-note field-error">From must not be after To.</p>}
            <form
              className="flex gap-2"
              onSubmit={(e) => {
                e.preventDefault();
                handleChat();
              }}
            >
              <input
                ref={questionRef}
                value={question}
                onChange={(e) => setQuestion(e.target.value)}
                placeholder="Ask a question about your documents..."
                className="flex-1 rounded-lg border border-stone-300 px-4 py-2.5 text-sm focus:outline-none focus:ring-2 focus:ring-emerald-600 focus:border-transparent"
              />
              <button
                type="submit"
                disabled={!question.trim() || chatLoading || rangeInvalid}
                className="rounded-lg bg-emerald-700 text-white px-4 py-2.5 text-sm font-medium hover:bg-emerald-800 disabled:opacity-40 disabled:cursor-not-allowed transition-colors flex items-center gap-2"
              >
                <Send size={15} />
              </button>
            </form>
          </div>
        </section>
      </main>
      {viewer && (
        <DocumentDialog
          state={viewer}
          onClose={() => guarded(closeDocument)}
          onRetry={() => loadDocument(viewer.path, viewer.chunk, viewer.passageRequested)}
          onSaved={documentSaved}
          onDocChange={documentChanged}
          onEditState={(next) => { editGuardRef.current = next; }}
          onGuard={guarded}
          discardAsk={discardAsk !== null}
          onKeepEditing={() => setDiscardAsk(null)}
          onDiscard={() => { const ask = discardAsk; if (!ask) return; setDiscardAsk(null); editGuardRef.current = { dirty: false, saving: false }; ask.proceed(); }}
        />
      )}
    </div>
  );
}
