import { describe, it, expect } from 'vitest';
import {
  SessionArchivedError,
  SessionBusyError,
  classifySessionError,
  isSessionOwnedError,
} from './errors.ts';

describe('session errors', () => {
  it('SessionArchivedError 与 SessionBusyError 具备稳定 name/code/sessionId', () => {
    const archived = new SessionArchivedError('sess-a');
    expect(archived.name).toBe('SessionArchivedError');
    expect(archived.code).toBe('session-archived');
    expect(archived.sessionId).toBe('sess-a');

    const cause = new Error('write handle held');
    const busy = new SessionBusyError('sess-b', { cause });
    expect(busy.name).toBe('SessionBusyError');
    expect(busy.code).toBe('session-busy');
    expect(busy.sessionId).toBe('sess-b');
    expect(busy.cause).toBe(cause);
  });

  it('classifySessionError 识别实例与热重载跨实例 duck-typing，其余归 other', () => {
    expect(classifySessionError(new SessionArchivedError('s1'))).toBe('session-archived');
    expect(classifySessionError(new SessionBusyError('s2'))).toBe('session-busy');
    expect(classifySessionError({ code: 'session-archived' })).toBe('session-archived');
    expect(classifySessionError({ code: 'session-busy' })).toBe('session-busy');
    expect(classifySessionError(new Error('network timeout'))).toBe('other');
    expect(classifySessionError(null)).toBe('other');
    expect(classifySessionError(undefined)).toBe('other');
  });

  it('isSessionOwnedError 按 name 与 message 双条件识别写句柄冲突', () => {
    const byName = Object.assign(new Error('wrapped error'), { name: 'SessionAlreadyOwnedError' });
    expect(isSessionOwnedError(byName)).toBe(true);

    const byMessage = new Error('Session abc is already owned by an active write handle');
    expect(isSessionOwnedError(byMessage)).toBe(true);

    expect(isSessionOwnedError('Session x is already owned by an active write handle')).toBe(true);
    expect(isSessionOwnedError(new Error('not found'))).toBe(false);
    expect(isSessionOwnedError(null)).toBe(false);
  });
});
