import { describe, expect, it } from 'vitest';
import { editOutcome } from '@/lib/notify/send';

// ———————————————————————————————————————————————————————————————————————
// 13–14 Dec 2026: the group kept receiving brand-new pinned standings
// panels at irregular times, several a day.
//
// refreshPin edits the panel in place every five-minute tick — about 288
// edits a day — and reposted whenever the edit "failed". editText returned a
// boolean, so a network timeout (botRaw turns those into null), a 429 and a
// 5xx all read the same as "the message is gone". Those reposts bypass
// sendGroup, so neither quiet hours nor the daily ceiling could stop them.
//
// Skipping a refresh costs nothing; another follows in five minutes.
// Reposting wrongly is spam. So only an explicit "unreachable" counts.
// ———————————————————————————————————————————————————————————————————————
describe('editOutcome', () => {
  it('a successful edit is an edit', () => {
    expect(editOutcome({ ok: true })).toBe('edited');
  });

  it('"not modified" means the panel already says this — not a failure', () => {
    expect(editOutcome({ ok: false, description: 'Bad Request: message is not modified' })).toBe('edited');
  });

  it('a network error is UNKNOWN, never gone — this is the whole bug', () => {
    // botRaw catches a fetch failure and returns null. Reading that as
    // "gone" is what produced a new pinned panel every time Telegram
    // hiccupped.
    expect(editOutcome(null)).toBe('unknown');
  });

  it('rate limiting and server errors are unknown, not gone', () => {
    expect(editOutcome({ ok: false, description: 'Too Many Requests: retry after 12' })).toBe('unknown');
    expect(editOutcome({ ok: false, description: 'Bad Gateway' })).toBe('unknown');
    expect(editOutcome({ ok: false, description: 'Internal Server Error' })).toBe('unknown');
  });

  it('an unrecognised failure is unknown, so a new Telegram message cannot cause spam', () => {
    expect(editOutcome({ ok: false, description: 'Bad Request: some reason nobody has seen yet' })).toBe('unknown');
    expect(editOutcome({ ok: false })).toBe('unknown');
  });

  it('only a genuinely unreachable message is gone', () => {
    for (const d of [
      'Bad Request: message to edit not found',
      "Bad Request: message can't be edited",
      'Bad Request: MESSAGE_ID_INVALID',
      'Bad Request: chat not found',
      'Forbidden: bot was kicked from the supergroup chat',
      'Bad Request: not enough rights to send text messages to the chat',
    ]) {
      expect(editOutcome({ ok: false, description: d })).toBe('gone');
    }
  });

  it('matches the reason whatever its case', () => {
    expect(editOutcome({ ok: false, description: 'BAD REQUEST: MESSAGE TO EDIT NOT FOUND' })).toBe('gone');
  });
});
