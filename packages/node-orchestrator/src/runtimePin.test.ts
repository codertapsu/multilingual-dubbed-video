import fsp from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * The Node.js the orchestrator sidecar is built on (scripts/package/
 * pinned-downloads.json, fetch-node.*). It is the backend's runtime: the build
 * took whatever node was on PATH until 2026-11-29, and Windows builds shipped
 * 24.15.0, whose libuv (1.51.0) passed RtlGetVersion an OSVERSIONINFOW with no
 * size on every TCP connect. Now and then Windows wrote past it onto the /GS
 * cookie, and the backend died with a silent 0xC0000409 (three times on
 * 2026-11-28/29, each a few seconds into an engine start's health polling).
 */
const root = path.resolve(import.meta.dirname, '../../..');

interface NodePin {
  version: string;
  [triple: string]: string | { url: string; sha256: string };
}

async function pins(): Promise<{ node: NodePin; uv: Record<string, string> }> {
  return JSON.parse(await fsp.readFile(path.join(root, 'scripts/package/pinned-downloads.json'), 'utf8'));
}

function semver(v: string): [number, number, number] {
  const [a = 0, b = 0, c = 0] = v.replace(/^v/, '').split('.').map(Number);
  return [a, b, c];
}

function atLeast(v: string, min: string): boolean {
  const [x, y] = [semver(v), semver(min)];
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i]! > y[i]!;
  return true;
}

describe('the Node.js runtime pin', () => {
  it('is a 24.x with the libuv connect fix (24.21.0 or later)', async () => {
    const { node } = await pins();
    expect(node.version).toMatch(/^24\.\d+\.\d+$/);
    // 24.16.0 has the connect fix (libuv 1.52); 24.21.0 also has the fs.watch fix that 24.16.0 broke.
    expect(atLeast(node.version, '24.21.0')).toBe(true);
  });

  it('covers every target the uv pin covers, each from nodejs.org at that version, with a real sha256', async () => {
    const { node, uv } = await pins();
    const triples = Object.keys(uv).filter((k) => k.includes('-'));
    expect(triples.length).toBeGreaterThan(0);
    for (const triple of triples) {
      const pin = node[triple];
      expect(pin, triple).toBeTypeOf('object');
      const { url, sha256 } = pin as { url: string; sha256: string };
      expect(url, triple).toMatch(new RegExp(`^https://nodejs\\.org/dist/v${node.version.replace(/\./g, '\\.')}/`));
      expect(url, triple).toMatch(triple.includes('windows') ? /\/node\.exe$/ : /\.tar\.gz$/);
      expect(sha256, triple).toMatch(/^[0-9a-f]{64}$/);
    }
  });

  it('is what both build scripts use, never PATH', async () => {
    for (const f of ['build-orchestrator.ps1', 'build-orchestrator.sh']) {
      const text = await fsp.readFile(path.join(root, 'scripts/package', f), 'utf8');
      expect(text, f).toMatch(/fetch-node\.(ps1|sh)/);
      expect(text, f).not.toMatch(/\(Get-Command node\)\.Source|NODE_BIN:-\$\(command -v node\)/);
    }
  });
});
