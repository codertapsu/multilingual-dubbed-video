#!/usr/bin/env node
// Publish the user-facing docs to the public release repository.
//
// The app links to these documents (error banners' "docs" links, Help's
// troubleshooting page, setup hints): they must stay readable once the source
// repository is private. This copies the release README, LICENSE, NOTICE.md
// and PUBLIC_DOCS into a clone of the release repository. A link to anything
// not published there (a developer doc, a source file) becomes its plain
// words, never a 404.
//
// usage: node scripts/release-docs.mjs [--yes] [--repo owner/name]
//   Dry run by default: lists what would change. --yes commits and pushes.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { RELEASE_REPO } from './release-repos.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** The docs the app links to (docs/<name>), published with every release. */
export const PUBLIC_DOCS = ['USER_GUIDE.md', 'TROUBLESHOOTING.md', 'PROVIDERS.md', 'VOICES.md', 'VOICE_CLONING.md', 'MODEL_SETUP.md', 'ENGINE_PACKS.md'];

/** Every file of the release repository, by its path there, and where it comes from here. */
export function publishedFiles() {
  return [
    { to: 'README.md', from: 'docs/release-repo/README.md' },
    { to: 'LICENSE', from: 'LICENSE' },
    { to: 'NOTICE.md', from: 'NOTICE.md' },
    ...PUBLIC_DOCS.map((d) => ({ to: `docs/${d}`, from: `docs/${d}` })),
  ];
}

/**
 * A doc as the release repository shows it: a relative link to a file that
 * is not published there becomes its words (an image, nothing). Links with a
 * scheme and in-page anchors stay. `at` is the doc's own path there. Pure.
 */
export function publicMarkdown(text, at, published) {
  return text.replace(/(!?)\[([^\]\n]*)\]\(([^)\s]+)(\s+"[^"]*")?\)/g, (all, bang, label, target) => {
    if (/^[a-z][a-z0-9+.-]*:/i.test(target) || target.startsWith('#')) return all;
    const file = target.split('#')[0];
    const resolved = path.posix.normalize(path.posix.join(path.posix.dirname(at), file));
    if (published.has(resolved)) return all;
    return bang ? '' : label;
  });
}

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...opts }).trim();
}

function main() {
  const argv = process.argv.slice(2);
  const yes = argv.includes('--yes');
  const at = argv.indexOf('--repo');
  const repo = at >= 0 ? argv[at + 1] : (process.env.GH_REPO_DOCS ?? RELEASE_REPO);
  const version = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;
  const work = path.join(os.tmpdir(), `vd-release-docs-${repo.replace(/[^a-z0-9]+/gi, '-')}`);

  if (!fs.existsSync(path.join(work, '.git'))) {
    fs.rmSync(work, { recursive: true, force: true });
    execFileSync('git', ['clone', '--quiet', `https://github.com/${repo}.git`, work], { stdio: 'inherit' });
  }
  const hasMain = git(work, ['ls-remote', '--heads', 'origin', 'main']) !== '';
  if (hasMain) {
    git(work, ['fetch', '--quiet', 'origin', 'main']);
    git(work, ['checkout', '--quiet', '-B', 'main', 'origin/main']);
    git(work, ['reset', '--quiet', '--hard', 'origin/main']);
  } else {
    git(work, ['checkout', '--quiet', '--orphan', 'main']);
  }

  const files = publishedFiles();
  const published = new Set(files.map((f) => f.to));
  for (const f of files) {
    let text = fs.readFileSync(path.join(ROOT, f.from), 'utf8').replace(/\r\n/g, '\n');
    if (f.to.endsWith('.md')) text = publicMarkdown(text, f.to, published);
    const dest = path.join(work, f.to);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, text);
  }
  git(work, ['add', '-A']);
  const changed = git(work, ['status', '--porcelain']);
  if (!changed) {
    console.log(`release-docs: ${repo} already has the docs of ${version}.`);
    return;
  }
  console.log(`release-docs: ${repo} would change:\n${changed}`);
  if (!yes) {
    console.log('(dry run: re-run with --yes to commit and push)');
    git(work, ['reset', '--quiet']);
    return;
  }
  git(work, ['commit', '--quiet', '-m', `docs: VideoDubber ${version}`]);
  execFileSync('git', ['push', '--quiet', 'origin', 'main'], { cwd: work, stdio: 'inherit' });
  console.log(`release-docs: pushed the docs of ${version} to ${repo}.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
