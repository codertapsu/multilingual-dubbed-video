/**
 * The logs' last lines on the way out. The process `exit` event runs nothing
 * asynchronous, so what logFiles.ts still holds is written here with
 * synchronous calls: the one place a log may wait for the disk, because the
 * process is leaving anyway (the graceful close, POST /shutdown, a fatal
 * error's exit). Kept apart so that logFiles.ts can be checked for having no
 * synchronous call at all.
 */
import { appendFileSync, mkdirSync } from 'node:fs';
import path from 'node:path';

import { takeQueuedText } from './logFiles.js';

export function flushLogsAtExit(): void {
  for (const { file, text } of takeQueuedText()) {
    try {
      mkdirSync(path.dirname(file), { recursive: true });
      appendFileSync(file, text, 'utf8');
    } catch {
      /* leaving anyway */
    }
  }
}
