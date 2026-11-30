import { describe, expect, it } from 'vitest';
import type { TranscriptSegment } from '@videodubber/shared';
import { lockedTranslations } from './lockedLines.js';

const line = (id: string, sourceText: string, extra: Partial<TranscriptSegment> = {}): TranscriptSegment => ({
  id,
  index: Number(id.slice(-4)) - 1,
  startMs: 0,
  endMs: 1000,
  sourceText,
  ...extra,
});

describe('the locked translations a translation keeps (claude-dubber, 2026-11-30)', () => {
  it('a locked line with its text, whose source line has the same id and words', () => {
    const source = [line('seg_0001', '你好'), line('seg_0002', '谢谢 '), line('seg_0003', '走吧'), line('seg_0004', '快跑')];
    const saved = [
      line('seg_0001', '你好', { translatedText: 'Xin chào', locked: true, voiceId: 'vp_mine' }),
      line('seg_0002', '谢谢', { translatedText: 'Cảm ơn', locked: true }),
      // Not locked: translated again.
      line('seg_0003', '走吧', { translatedText: 'Đi thôi' }),
      // Its words changed since it was locked: translated again.
      line('seg_0004', '快走', { translatedText: 'Đi nhanh', locked: true }),
      // Locked, but its line is gone.
      line('seg_0009', '再见', { translatedText: 'Tạm biệt', locked: true }),
    ];
    const kept = lockedTranslations(source, saved);
    expect([...kept.keys()]).toEqual(['seg_0001', 'seg_0002']);
    expect(kept.get('seg_0001')).toMatchObject({ translatedText: 'Xin chào', voiceId: 'vp_mine' });
  });

  it('never an empty locked line', () => {
    expect(lockedTranslations([line('seg_0001', '你好')], [line('seg_0001', '你好', { translatedText: '  ', locked: true })]).size).toBe(0);
  });
});
