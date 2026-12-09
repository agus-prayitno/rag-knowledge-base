/** One finished question and answer, as the browser remembers it. */
export interface ChatTurn { question: string; answer: string; source_paths: string[] }
/** What the browser sends with a follow up: a rolling summary plus the newest finished turns. */
export interface ChatSession { summary: string | null; turns: ChatTurn[] }

/** Newest turns kept word for word after a summary. */
export const SESSION_KEEP_TURNS = 2;
export const MAX_TURN_QUESTION_CHARS = 2000;
export const MAX_TURN_ANSWER_CHARS = 4000;
export const MAX_SUMMARY_CHARS = 4000;
export const MAX_TURN_SOURCE_PATHS = 20;
export const MAX_REWRITE_CHARS = 2000;
export const DEFAULT_SESSION_SUMMARY_BYTES = 16384;
export const DEFAULT_SESSION_MAX_BYTES = 65536;
export const DEFAULT_SESSION_MAX_TURNS = 20;
/** Minutes with no question or finished answer before the browser drops its saved conversation (24 hours). */
export const DEFAULT_SESSION_IDLE_MINUTES = 1440;

const encoder = new TextEncoder();

/** UTF-8 length of `JSON.stringify({ summary, turns })`. Browser and server both use this one function. */
export function sessionBytes(session: ChatSession): number {
  return encoder.encode(JSON.stringify({ summary: session.summary, turns: session.turns })).length;
}

/** A follow up has at least one remembered turn, or a summary that is not blank. */
export function isFollowUp(session: ChatSession | undefined | null): session is ChatSession {
  return Boolean(session) && (session!.turns.length > 0 || (session!.summary ?? '').trim() !== '');
}

/** Drops the oldest turns until both caps hold, then the summary if no turns are left. An empty session always fits. */
export function fitSession(session: ChatSession, maxBytes: number, maxTurns: number): { session: ChatSession; dropped: number; droppedSummary: boolean } {
  let turns = session.turns;
  let summary = session.summary;
  if (turns.length > maxTurns) turns = turns.slice(turns.length - maxTurns);
  while (turns.length > 0 && sessionBytes({ summary, turns }) > maxBytes) turns = turns.slice(1);
  let droppedSummary = false;
  if (turns.length === 0 && summary !== null && sessionBytes({ summary, turns }) > maxBytes) { summary = null; droppedSummary = true; }
  const dropped = session.turns.length - turns.length;
  if (dropped === 0 && !droppedSummary) return { session, dropped: 0, droppedSummary: false };
  return { session: { summary, turns }, dropped, droppedSummary };
}
