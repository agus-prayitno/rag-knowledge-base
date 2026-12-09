import { describe, expect, it } from 'vitest';
import { DEFAULT_SESSION_IDLE_MINUTES, fitSession, isFollowUp, sessionBytes, type ChatSession } from './index.js';

const turn = (question: string, answer = 'a') => ({ question, answer, source_paths: [] as string[] });

describe('session helpers', () => {
  it('measures UTF-8 bytes of the JSON form', () => {
    const session: ChatSession = { summary: 'é', turns: [] };
    expect(sessionBytes(session)).toBe(new TextEncoder().encode('{"summary":"é","turns":[]}').length);
    expect(sessionBytes(session)).toBeGreaterThan(JSON.stringify(session).length);
  });

  it('treats an empty or blank session as not a follow up', () => {
    expect(isFollowUp(undefined)).toBe(false);
    expect(isFollowUp({ summary: null, turns: [] })).toBe(false);
    expect(isFollowUp({ summary: '  ', turns: [] })).toBe(false);
    expect(isFollowUp({ summary: 'x', turns: [] })).toBe(true);
    expect(isFollowUp({ summary: null, turns: [turn('q')] })).toBe(true);
  });

  it('leaves a session that fits untouched', () => {
    const session = { summary: null, turns: [turn('q')] };
    const fitted = fitSession(session, 65536, 20);
    expect(fitted.session).toBe(session);
    expect(fitted.dropped).toBe(0);
  });

  it('drops the oldest turns for the turn cap and the byte cap', () => {
    const turns = [turn('1'), turn('2'), turn('3'), turn('4')];
    expect(fitSession({ summary: null, turns }, 65536, 3).session.turns.map((t) => t.question)).toEqual(['2', '3', '4']);
    const limit = sessionBytes({ summary: null, turns: turns.slice(2) });
    const fitted = fitSession({ summary: null, turns }, limit, 20);
    expect(fitted.session.turns.map((t) => t.question)).toEqual(['3', '4']);
    expect(fitted.dropped).toBe(2);
    expect(fitted.droppedSummary).toBe(false);
  });

  it('drops the summary only when no turns are left and it still does not fit', () => {
    const fitted = fitSession({ summary: 'x'.repeat(500), turns: [turn('q')] }, 100, 20);
    expect(fitted.session).toEqual({ summary: null, turns: [] });
    expect(fitted.dropped).toBe(1);
    expect(fitted.droppedSummary).toBe(true);
    expect(fitSession({ summary: null, turns: [] }, 100, 20).session).toEqual({ summary: null, turns: [] });
  });
});

describe('idle limit default (spec 0007, AC-11)', () => {
  it('is 24 hours in minutes, inside the range the server accepts', () => {
    expect(DEFAULT_SESSION_IDLE_MINUTES).toBe(1440);
    expect(DEFAULT_SESSION_IDLE_MINUTES).toBeGreaterThanOrEqual(5);
    expect(DEFAULT_SESSION_IDLE_MINUTES).toBeLessThanOrEqual(43200);
  });
});
