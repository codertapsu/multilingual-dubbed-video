/**
 * Casting: which voice speaks for each detected speaker (cast_voices).
 *
 * The rule the user gave the production agent: their own cloned voices first,
 * then the built-in ones, matched by gender. Measured on their real clones
 * (claude-dubber, 2026-11-21), two things shaped it:
 *  - a profile's gender is never taken from pitch (a male clone at 194 Hz sits
 *    above a female one at 174 Hz): profiles whose gender the user has not
 *    confirmed are not cast, and the caller is told which ones;
 *  - pairing speakers to voices by voice print gave noise for the men (the
 *    best pairing 0.73 against 0.65 ± 0.03 over all pairings) and a real signal
 *    for the women (1.01 against 0.78 ± 0.11): prints from a Chinese video
 *    with music against clean Vietnamese clones. So voices are paired by pitch
 *    rank (the higher-pitched speaker gets the higher-pitched voice; sorted
 *    matching minimises the total pitch distance), and by print only when the
 *    best pairing beats the mean of all pairings by two standard deviations.
 *
 * The crowd (claude-dubber report, 2026-11-23, F4): the speakers past the
 * distinct voices used to share ONE default voice, the first of their gender,
 * which was always the user's first clone and also a main character's voice:
 * 59 minor men of the 27.8-hour series spoke with the user's own voice. Now
 * the minor speakers of a gender share a POOL of clamp(ceil(minor / 10), 3, 6)
 * voices (settings.minorVoices overrides it), taken from the built-in voices
 * no main speaker has, never a clone unless the user picks one; when the
 * spare built-ins run out, the voices of the least-heard cast speakers are
 * shared too. The rotation is dialogue-aware: speakers who answer each other
 * get different pool voices where the pool allows. Built-ins that sound like
 * one of the user's clones are left out of shared use (and named), and voice
 * a main speaker only when that gives every speaker a voice of their own
 * (otherwise two main characters would sound alike). A speaker of unknown
 * gender keeps the project voice.
 *
 * A series shares further (claude-dubber, Tây Du Ký, 2026-12-01, #12): two
 * speakers who are never in the same part can share a voice unheard. So the
 * pool of a series takes every built-in voice of the gender, the main
 * speakers' too, and a minor speaker goes where the speakers on the voice are
 * least heard in its parts (CastOptions.presence). 96 minor men had shared 3
 * voices there, and three named characters of part 7 spoke with one. Pure.
 */

export type CastGender = 'female' | 'male';

export interface CastSpeaker {
  speakerId: string;
  /** Talk time: the most-heard speakers get the distinct voices. */
  minutes: number;
  gender?: CastGender | 'unknown';
  f0Hz?: number;
  print?: readonly number[];
  /**
   * A narrator or a system voice (castGroups.ts): never given a lead voice or
   * one of the user's clones, a built-in one instead. MD001's system voice
   * outranked every woman (claude-dubber, 2026-11-27).
   */
  voiceOver?: boolean;
  /**
   * A character the character sheet names (castGroups.ts). When the sheet
   * names characters of a gender, the user's lead voices and clones go to
   * them only: an unnamed id can be many minor voices in one cluster
   * (Phong Thủy Thiên Sư's SPEAKER_36, 18.4 min of soldiers and commanders,
   * took lead voice 2 from the named Tổ Sư Gia; claude-dubber, 2026-11-27).
   */
  named?: boolean;
}

export interface CastVoice {
  voiceId: string;
  name: string;
  kind: 'profile' | 'preset';
  /** For a profile: only a confirmed gender casts. */
  gender?: CastGender;
  genderConfirmed?: boolean;
  f0Hz?: number;
  print?: readonly number[];
  /** Kept for one main character (VoiceProfile.mainOnly): never in a pool, never a default. */
  mainOnly?: boolean;
}

export interface CastAssignment {
  speakerId: string;
  voiceId: string;
  voiceName: string;
  /**
   * How it was chosen: `pool` is a minor speaker on one of the shared voices,
   * `lead` one of the user's lead voices, in their order, on the most-heard characters.
   */
  by: 'pitch-rank' | 'print' | 'order' | 'default' | 'pool' | 'lead';
}

/** One voice the minor speakers of a gender share. */
export interface CastPoolVoice {
  voiceId: string;
  name: string;
  /**
   * `spare`: a built-in no main speaker has; `reused`: also the voice of a
   * main speaker (one of the least heard); `picked`: the user chose it.
   */
  from: 'spare' | 'reused' | 'picked';
  /** The main speaker whose voice it also is. */
  sharedWith?: string;
  /** The minor speakers on it, and their talk time together. */
  speakers: string[];
  minutes: number;
}

/** The voices the minor speakers of one gender share. */
export interface CastPool {
  /** Speakers past the distinct voices. */
  minorSpeakers: number;
  /**
   * Voices wanted for them: settings.minorVoices, or clamp(ceil(minor / 10), 3, 6);
   * in a series, every built-in voice the gender has (see `byParts`).
   */
  size: number;
  voices: CastPoolVoice[];
  /**
   * A series in this many parts: the pool took every built-in voice of the
   * gender, and speakers heard in the same parts were kept on different ones.
   */
  byParts?: number;
}

/** A built-in voice left out of shared use: it sounds like one of the user's clones. */
export interface CastSoundalike {
  voiceId: string;
  name: string;
  cloneId: string;
  cloneName: string;
  /** Cosine of the two voice prints. */
  similarity: number;
}

export interface CastProposal {
  assignments: CastAssignment[];
  /**
   * The voice of a speaker of each gender who has none of their own (one
   * detected later): the first voice of the minor pool, never a clone unless
   * the user picked it.
   */
  defaults: Partial<Record<CastGender, string>>;
  /** Speakers left to the project voice (gender unknown). */
  unassigned: string[];
  /** Profiles not cast because their gender is not confirmed. */
  unconfirmed: { voiceId: string; name: string }[];
  notes: string[];
  /** Per gender, the voices its minor speakers share. */
  pools: Partial<Record<CastGender, CastPool>>;
  /** Built-in voices kept out of shared use. */
  soundalikes: CastSoundalike[];
}

/** How often two speakers' turns follow each other (dialogueAdjacency). */
export type DialogueAdjacency = ReadonlyMap<string, ReadonlyMap<string, number>>;

/** A speaker's minutes in each part of a series, by the part's number (seriesPresence). */
export type SeriesPresence = ReadonlyMap<string, ReadonlyMap<number, number>>;

export interface CastOptions {
  /** settings.minorVoices: voices per gender for the minor speakers. */
  minorVoices?: number;
  /**
   * The user's lead voices (Preferences.leadVoices), in order per gender: the
   * first goes to the most-heard character of that gender, the second to the
   * next one, and so on, before the other voices are paired; never to a
   * narrator or a system voice ("leads first", 2026-11-27).
   */
  leads?: Partial<Record<CastGender, readonly string[]>>;
  /**
   * Voices named for speakers by hand (cast_voices swaps): those speakers are
   * left to them (withSwaps writes them) and those voices to no one else.
   * The pairing still gave the female lead clone, pinned to the heroine, to a
   * fox demon too (claude-dubber, Săn Yêu, 2026-11-27).
   */
  pins?: readonly { speakerId: string; voiceId: string }[];
  /** Who answers whom: minor speakers with adjacent turns get different pool voices. */
  adjacency?: DialogueAdjacency;
  /**
   * A series: where each speaker talks, per part. Two speakers who never share
   * a part can share a voice unheard, so the pool takes every built-in voice
   * and keeps the speakers of a part apart (finding #12).
   */
  presence?: SeriesPresence;
  /** The pool the user picked per gender (voice ids; clones allowed): replaces the automatic one. */
  minorPool?: Partial<Record<CastGender, readonly string[]>>;
  /** Override of {@link SOUNDALIKE_COSINE} (tests). */
  soundalikeCosine?: number;
}

/**
 * Prints closer than this are the same voice to a listener. Measured on the
 * user's 11 clones and the 25 VieNeu built-ins (512-dim prints of the speaker
 * detection model, 2026-11-23): two different built-in voices of a gender come
 * to 0.42 ± 0.11, at most 0.68 (91 male and 55 female pairs); a clone against
 * a built-in it was not made from at most 0.63; the clones made from a
 * built-in voice against that voice 0.82 to 0.85 ("Thiện Minh" 0.84, "Adam
 * Tốp Tốp"/adam-bua 0.84, two clones near truc-ly 0.82 and 0.85). 0.75 sits in
 * the middle of that gap.
 */
export const SOUNDALIKE_COSINE = 0.75;

/** Most voices a minor pool may have (the setting's ceiling). */
export const MAX_MINOR_VOICES = 12;

/** Two turns this close are an exchange (one speaker answers the other). */
export const DIALOGUE_GAP_MS = 5000;

/** Two speakers each heard this long in one part, on one voice, are named in a note (claude-dubber's threshold). */
export const CLASH_REPORT_MINUTES = 0.3;

/**
 * Each speaker's minutes in each part of a series, from the series' lines and
 * its parts' windows: a line counts in the part where it starts (before the
 * first part, in the first; past the last, in the last). Pure.
 */
export function seriesPresence(
  lines: readonly { speakerId?: string; startMs: number; endMs: number }[],
  parts: readonly { index: number; startMs: number; endMs: number }[],
): Map<string, Map<number, number>> {
  const sorted = [...parts].sort((a, b) => a.startMs - b.startMs);
  const out = new Map<string, Map<number, number>>();
  if (sorted.length === 0) return out;
  for (const l of lines) {
    if (!l.speakerId) continue;
    // The last part starting at or before the line (binary search).
    let lo = 0;
    let hi = sorted.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (sorted[mid]!.startMs <= l.startMs) lo = mid;
      else hi = mid - 1;
    }
    const part = sorted[lo]!.index;
    const row = out.get(l.speakerId) ?? new Map<number, number>();
    row.set(part, (row.get(part) ?? 0) + Math.max(0, l.endMs - l.startMs) / 60_000);
    out.set(l.speakerId, row);
  }
  return out;
}

/** The parts a presence map knows of. */
function partCount(presence: SeriesPresence | undefined): number {
  const parts = new Set<number>();
  for (const row of presence?.values() ?? []) for (const p of row.keys()) parts.add(p);
  return parts.size;
}

/** Minutes two speakers are heard in the same parts: per part, the lesser of their two. Pure. */
function together(a: ReadonlyMap<number, number> | undefined, b: ReadonlyMap<number, number> | undefined): number {
  if (!a || !b) return 0;
  let t = 0;
  for (const [part, m] of a) {
    const o = b.get(part);
    if (o !== undefined) t += Math.min(m, o);
  }
  return t;
}

/**
 * The parts where two speakers of one pool voice (its main speaker included)
 * are each heard {@link CLASH_REPORT_MINUTES} or more: per part, the first
 * such voice, in part order. Pure.
 */
function partClashes(pool: readonly CastPoolVoice[], presence: SeriesPresence): { part: number; voice: string; speakers: string[] }[] {
  const byPart = new Map<number, { voice: string; speakers: string[] }>();
  for (const v of pool) {
    const inPart = new Map<number, string[]>();
    for (const o of [...(v.sharedWith ? [v.sharedWith] : []), ...v.speakers]) {
      for (const [part, minutes] of presence.get(o) ?? new Map<number, number>()) {
        if (minutes < CLASH_REPORT_MINUTES) continue;
        inPart.set(part, [...(inPart.get(part) ?? []), o]);
      }
    }
    for (const [part, speakers] of inPart) {
      if (speakers.length >= 2 && !byPart.has(part)) byPart.set(part, { voice: v.name, speakers });
    }
  }
  return [...byPart.entries()].sort((a, b) => a[0] - b[0]).map(([part, c]) => ({ part, ...c }));
}

/** Cosine similarity of two prints (0 when either is missing or empty). Pure. */
export function cosine(a: readonly number[] | undefined, b: readonly number[] | undefined): number {
  if (!a || !b || a.length === 0 || a.length !== b.length) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na > 0 && nb > 0 ? dot / Math.sqrt(na * nb) : 0;
}

/**
 * Voices for the minor speakers of a gender: the setting when it is a number
 * of voices (1..12), else clamp(ceil(minor / 10), 3, 6): 59 minor men get 6,
 * about 10 each. Three was too few (~20 speakers per voice on the series). Pure.
 */
export function minorPoolSize(minorSpeakers: number, override?: number): number {
  if (override !== undefined && Number.isFinite(override) && override >= 1) {
    return Math.min(MAX_MINOR_VOICES, Math.round(override));
  }
  return Math.min(6, Math.max(3, Math.ceil(Math.max(0, minorSpeakers) / 10)));
}

/**
 * How often each pair of speakers takes turns: consecutive lines of two
 * different speakers less than `maxGapMs` apart (lines with no speaker are
 * skipped over). Symmetric. Pure.
 */
export function dialogueAdjacency(
  lines: readonly { speakerId?: string; startMs: number; endMs: number }[],
  maxGapMs = DIALOGUE_GAP_MS,
): Map<string, Map<string, number>> {
  const sorted = lines.filter((l) => l.speakerId).sort((a, b) => a.startMs - b.startMs);
  const out = new Map<string, Map<string, number>>();
  const bump = (a: string, b: string): void => {
    const row = out.get(a) ?? new Map<string, number>();
    row.set(b, (row.get(b) ?? 0) + 1);
    out.set(a, row);
  };
  for (let i = 1; i < sorted.length; i++) {
    const prev = sorted[i - 1]!;
    const cur = sorted[i]!;
    if (prev.speakerId === cur.speakerId || cur.startMs - prev.endMs > maxGapMs) continue;
    bump(prev.speakerId!, cur.speakerId!);
    bump(cur.speakerId!, prev.speakerId!);
  }
  return out;
}

/** Built-in voices whose print is within `threshold` of a clone's (the closest clone named). Pure. */
export function findSoundalikes(voices: readonly CastVoice[], threshold = SOUNDALIKE_COSINE): CastSoundalike[] {
  const clones = voices.filter((v) => v.kind === 'profile' && v.print?.length);
  const out: CastSoundalike[] = [];
  for (const v of voices) {
    if (v.kind !== 'preset' || !v.print?.length) continue;
    let best: { clone: CastVoice; sim: number } | undefined;
    for (const c of clones) {
      const sim = cosine(v.print, c.print);
      if (sim >= threshold && (!best || sim > best.sim)) best = { clone: c, sim };
    }
    if (best) {
      out.push({ voiceId: v.voiceId, name: v.name, cloneId: best.clone.voiceId, cloneName: best.clone.name, similarity: Math.round(best.sim * 100) / 100 });
    }
  }
  return out;
}

/** All orderings of 0..n-1 (n <= 7), or undefined when there are too many to try. */
function permutations(n: number): number[][] | undefined {
  if (n > 7) return undefined;
  const out: number[][] = [];
  const walk = (prefix: number[], rest: number[]): void => {
    if (rest.length === 0) out.push(prefix);
    for (const [i, r] of rest.entries()) walk([...prefix, r], [...rest.slice(0, i), ...rest.slice(i + 1)]);
  };
  walk([], Array.from({ length: n }, (_, i) => i));
  return out;
}

/** Pair speakers to voices of one gender (both lists the same length). */
function pair(speakers: readonly CastSpeaker[], voices: readonly CastVoice[], notes: string[], gender: CastGender): CastAssignment[] {
  const k = speakers.length;
  // By print, when it is clearly better than chance (two standard deviations).
  const perms = permutations(k);
  if (perms && k >= 2 && speakers.every((s) => s.print?.length) && voices.every((v) => v.print?.length)) {
    const sim = speakers.map((s) => voices.map((v) => cosine(s.print, v.print)));
    const totals = perms.map((p) => p.reduce((t, vi, si) => t + sim[si]![vi]!, 0));
    const mean = totals.reduce((a, b) => a + b, 0) / totals.length;
    const std = Math.sqrt(totals.reduce((a, b) => a + (b - mean) ** 2, 0) / totals.length);
    const bestAt = totals.indexOf(Math.max(...totals));
    if (std > 0 && totals[bestAt]! >= mean + 2 * std) {
      notes.push(`${gender}: paired by voice print (best ${totals[bestAt]!.toFixed(2)} against ${mean.toFixed(2)} ± ${std.toFixed(2)}).`);
      return perms[bestAt]!.map((vi, si) => ({ speakerId: speakers[si]!.speakerId, voiceId: voices[vi]!.voiceId, voiceName: voices[vi]!.name, by: 'print' as const }));
    }
  }
  // By pitch rank, when every one of them has a pitch.
  if (speakers.every((s) => s.f0Hz) && voices.every((v) => v.f0Hz)) {
    const s = [...speakers].sort((a, b) => a.f0Hz! - b.f0Hz!);
    const v = [...voices].sort((a, b) => a.f0Hz! - b.f0Hz!);
    return s.map((sp, i) => ({ speakerId: sp.speakerId, voiceId: v[i]!.voiceId, voiceName: v[i]!.name, by: 'pitch-rank' as const }));
  }
  notes.push(`${gender}: no pitch measured for every speaker and voice, so the most-heard speakers got the voices in list order.`);
  return speakers.map((sp, i) => ({ speakerId: sp.speakerId, voiceId: voices[i]!.voiceId, voiceName: voices[i]!.name, by: 'order' as const }));
}

/**
 * The minor speakers of one gender on their pool, most-heard first: each
 * takes the pool voice whose speakers it clashes with least, then the one
 * with the fewest speakers, then the least heard: a rotation that spreads the
 * biggest minor parts first. A clash is a turn one answers the other in
 * (dialogueAdjacency); in a series also twice the minutes the two are heard
 * in the same parts (claude-dubber's weights, which kept 107 men of Tây Du Ký
 * apart on 11 voices). Mutates the pool. Pure otherwise.
 */
function rotate(
  minors: readonly CastSpeaker[],
  pool: CastPoolVoice[],
  adjacency: DialogueAdjacency | undefined,
  presence?: SeriesPresence,
): CastAssignment[] {
  const owners = pool.map((p) => new Set<string>(p.sharedWith ? [p.sharedWith] : []));
  const clash = (speakerId: string, i: number): number => {
    const row = adjacency?.get(speakerId);
    const mine = presence?.get(speakerId);
    let n = 0;
    for (const o of owners[i]!) {
      n += row?.get(o) ?? 0;
      if (mine) n += 2 * together(mine, presence!.get(o));
    }
    return n;
  };
  const out: CastAssignment[] = [];
  for (const m of minors) {
    let best = 0;
    let bestKey: readonly [number, number, number] | undefined;
    for (let i = 0; i < pool.length; i++) {
      const key = [clash(m.speakerId, i), pool[i]!.speakers.length, pool[i]!.minutes] as const;
      if (!bestKey || key[0] < bestKey[0] || (key[0] === bestKey[0] && (key[1] < bestKey[1] || (key[1] === bestKey[1] && key[2] < bestKey[2])))) {
        bestKey = key;
        best = i;
      }
    }
    const voice = pool[best]!;
    voice.speakers.push(m.speakerId);
    voice.minutes = Math.round((voice.minutes + m.minutes) * 100) / 100;
    owners[best]!.add(m.speakerId);
    out.push({ speakerId: m.speakerId, voiceId: voice.voiceId, voiceName: voice.name, by: 'pool' });
  }
  return out;
}

/**
 * The proposed cast: per gender, the most-heard speakers get the distinct
 * voices (profiles first, then presets, soundalikes of a clone last), the
 * rest rotate over a pool of shared voices (see the module comment). Pure;
 * `apply` is the caller's.
 */
export function proposeCast(speakers: readonly CastSpeaker[], voices: readonly CastVoice[], opts: CastOptions = {}): CastProposal {
  const notes: string[] = [];
  const unconfirmed = voices.filter((v) => v.kind === 'profile' && !v.genderConfirmed).map((v) => ({ voiceId: v.voiceId, name: v.name }));
  // A voice named for a speaker by hand is that speaker's alone (opts.pins).
  const pinnedSpeakers = new Set((opts.pins ?? []).map((p) => p.speakerId));
  const pinnedVoices = new Set((opts.pins ?? []).map((p) => p.voiceId));
  const usable = voices.filter((v) => v.gender && (v.kind === 'preset' || v.genderConfirmed) && !pinnedVoices.has(v.voiceId));
  const ordered = [...usable].sort((a, b) => (a.kind === b.kind ? 0 : a.kind === 'profile' ? -1 : 1));
  // A clone named for a speaker by hand still speaks, so a built-in that
  // sounds like it is still a soundalike. Pinned, the clone left `usable`, and
  // built-in "Trúc Ly" (0.85 like the pinned "Nhỏ Ngọt Ngào") became a main
  // voice of Thái Hư beside it (claude-dubber, 2026-11-30, finding #8).
  const pinnedClones = voices.filter((v) => v.kind === 'profile' && v.gender && v.genderConfirmed && pinnedVoices.has(v.voiceId));
  const soundalikes = findSoundalikes([...usable, ...pinnedClones], opts.soundalikeCosine);
  const soundalike = new Set(soundalikes.map((s) => s.voiceId));
  const assignments: CastAssignment[] = [];
  const defaults: Partial<Record<CastGender, string>> = {};
  const pools: Partial<Record<CastGender, CastPool>> = {};
  for (const gender of ['male', 'female'] as const) {
    const mine = speakers.filter((s) => s.gender === gender && !pinnedSpeakers.has(s.speakerId)).sort((a, b) => b.minutes - a.minutes);
    if (mine.length === 0) continue;
    // The user's lead voices of this gender, in their order, each usable here once.
    const leadVoices: CastVoice[] = [];
    for (const id of opts.leads?.[gender] ?? []) {
      if (pinnedVoices.has(id)) continue;
      const v = usable.find((u) => u.voiceId === id && u.gender === gender);
      if (!v) {
        notes.push(
          `Lead voice ${id} is not one this project can use (another engine or language, or its gender is not confirmed): left out.`,
        );
      } else if (!leadVoices.includes(v)) {
        leadVoices.push(v);
      }
    }
    const isLead = (v: CastVoice): boolean => leadVoices.includes(v);
    const clones = ordered.filter((v) => v.gender === gender && v.kind === 'profile' && !isLead(v));
    // A built-in that sounds like a clone goes last (stable sort), and only
    // when it lets every speaker have a voice of their own: with a crowd to
    // share a pool anyway, it would only make a main character sound like the
    // one the clone speaks for.
    const presets = ordered
      .filter((v) => v.gender === gender && v.kind === 'preset' && !isLead(v))
      .sort((a, b) => Number(soundalike.has(a.voiceId)) - Number(soundalike.has(b.voiceId)));
    if (clones.length + presets.length + leadVoices.length === 0) {
      notes.push(`No ${gender} voice to cast: ${mine.length} ${gender} speaker(s) keep the project voice.`);
      continue;
    }
    const crowd = mine.length > leadVoices.length + clones.length + presets.length;
    const mainPresets = crowd ? presets.filter((v) => !soundalike.has(v.voiceId)) : presets;
    // In tiers, each taking the most-heard speakers still without a voice:
    // the user's lead voices in their order, then their clones, then the
    // built-in voices (clones and built-ins paired by print or pitch rank). A
    // narrator or a system voice takes neither a lead voice nor a clone.
    let rest = [...mine];
    const take = (count: number, eligible: (s: CastSpeaker) => boolean): CastSpeaker[] => {
      const taken: CastSpeaker[] = [];
      for (const s of rest) {
        if (taken.length >= count) break;
        if (eligible(s)) taken.push(s);
      }
      rest = rest.filter((s) => !taken.includes(s));
      return taken;
    };
    // The user's own voices (leads, clones) go to characters: never a
    // narrator, and when the sheet names characters of this gender, only them.
    const sheetNames = mine.some((s) => s.named === true);
    const character = (s: CastSpeaker): boolean => s.voiceOver !== true && (!sheetNames || s.named === true);
    const mains: CastAssignment[] = [];
    const leads = take(leadVoices.length, character);
    const men = gender === 'male' ? 'men' : 'women';
    for (const [i, who] of leads.entries()) {
      const v = leadVoices[i]!;
      mains.push({ speakerId: who.speakerId, voiceId: v.voiceId, voiceName: v.name, by: 'lead' });
      notes.push(`"${v.name}", your lead voice ${i + 1} for ${men}, speaks for ${who.speakerId}.`);
    }
    if (sheetNames && leads.length < leadVoices.length) {
      const unused = leadVoices.slice(leads.length).map((v) => `"${v.name}"`);
      notes.push(
        `${unused.join(', ')}: not used, as the character sheet names no more ${men} to give a lead voice. Speakers it does not name are given built-in voices; name a character in the sheet (one entry per speaker id) to give it one.`,
      );
    }
    const cloneTakers = take(clones.length, character);
    if (cloneTakers.length > 0) mains.push(...pair(cloneTakers, clones.slice(0, cloneTakers.length), notes, gender));
    // Said like the lead voices': in Thái Hư the sheet named one woman, the
    // lead voice was hers, and four clones went unused without a word
    // (claude-dubber, 2026-11-30, finding #8).
    if (sheetNames && cloneTakers.length < clones.length) {
      const unused = clones.slice(cloneTakers.length).map((v) => `"${v.name}"`);
      notes.push(
        `${unused.join(', ')}: your cloned voice(s) not used, as the character sheet names no more ${men} to give one. Speakers it does not name (they can be many people) are given built-in voices; name a character in the sheet (one entry per speaker id), or give a clone with a swap.`,
      );
    }
    // The built-ins: a narrator or a system voice first (it takes neither a
    // lead voice nor a clone, so this voice is its own, never a pool's), then
    // the characters the sheet names, then everyone else, each by talk time.
    // In Xuyên Không the unnamed groups left over from labelling lines by
    // their text (generic lines, some of them 0.4 min) took the built-ins,
    // while Chủng soái (19.9 min), the emperor (18.9) and the narrator (10.2)
    // shared pool voices (claude-dubber, 2026-12-01, finding #9).
    let presetSlots = mainPresets.length;
    const narrators = take(presetSlots, (s) => s.voiceOver === true);
    presetSlots -= narrators.length;
    const namedOnes = sheetNames ? take(presetSlots, (s) => s.named === true) : [];
    presetSlots -= namedOnes.length;
    const presetTakers = [...narrators, ...namedOnes, ...take(presetSlots, () => true)];
    if (presetTakers.length > 0) mains.push(...pair(presetTakers, mainPresets.slice(0, presetTakers.length), notes, gender));
    assignments.push(...mains);
    const minors = rest;

    // The pool: the user's pick, else the spare built-ins, then the voices of
    // the least-heard cast speakers. Always at least one voice when there is
    // one to give: it is the default for a speaker detected later.
    const minutesOf = new Map(mine.map((s) => [s.speakerId, s.minutes]));
    const mainOf = new Map(mains.map((a) => [a.voiceId, a.speakerId]));
    const voiceById = new Map([...clones, ...presets].map((v) => [v.voiceId, v]));
    const asked = [...new Set(opts.minorPool?.[gender] ?? [])].map((id) => voiceById.get(id)).filter((v): v is CastVoice => v !== undefined);
    // A voice kept for one main character is never shared by the crowd, even picked.
    const picked = asked.filter((v) => !v.mainOnly);
    for (const v of asked.filter((v) => v.mainOnly)) {
      notes.push(`"${v.name}" is kept for one main character: it is not one of the voices the minor speakers share.`);
    }
    const spare = presets.filter((v) => !mainOf.has(v.voiceId) && !soundalike.has(v.voiceId));
    // Built-ins only, never a clone: a clone on the crowd is what F4 was.
    const reusable = mains
      .filter((a) => voiceById.get(a.voiceId)?.kind === 'preset' && !soundalike.has(a.voiceId))
      .sort((a, b) => (minutesOf.get(a.speakerId) ?? 0) - (minutesOf.get(b.speakerId) ?? 0));
    // A series (two parts or more): speakers of different parts can share a
    // voice unheard. Unless the user sized the pool or picked its voices, it
    // takes every built-in voice of the gender, the main speakers' too (each
    // with its main speaker on it), and rotate() keeps the speakers of a part
    // apart. Tây Du Ký's 96 minor men shared 3 voices, and three named
    // characters of part 7 spoke with one (claude-dubber, 2026-12-01, #12).
    const parts = partCount(opts.presence);
    const presence = parts >= 2 ? opts.presence : undefined;
    const byParts = presence !== undefined && picked.length === 0 && opts.minorVoices === undefined;
    const size =
      picked.length > 0 ? picked.length : byParts ? spare.length + reusable.length : minorPoolSize(minors.length, opts.minorVoices);
    const want = picked.length > 0 || byParts ? size : Math.max(1, Math.min(size, minors.length));
    const pool: CastPoolVoice[] = [];
    const sharedWith = (voiceId: string): { sharedWith?: string } => (mainOf.has(voiceId) ? { sharedWith: mainOf.get(voiceId)! } : {});
    if (picked.length > 0) {
      for (const v of picked) pool.push({ voiceId: v.voiceId, name: v.name, from: 'picked', ...sharedWith(v.voiceId), speakers: [], minutes: 0 });
    } else {
      for (const v of spare.slice(0, want)) pool.push({ voiceId: v.voiceId, name: v.name, from: 'spare', speakers: [], minutes: 0 });
      if (pool.length < want) {
        const spareCount = pool.length;
        for (const a of reusable.slice(0, want - pool.length)) {
          pool.push({ voiceId: a.voiceId, name: a.voiceName, from: 'reused', sharedWith: a.speakerId, speakers: [], minutes: 0 });
        }
        const reused = pool.filter((p) => p.from === 'reused');
        // A series shares the main speakers' voices by design, not for want of spare ones.
        if (!byParts && minors.length > 0 && reused.length > 0) {
          notes.push(
            `${gender}: ${spareCount === 0 ? 'no spare built-in voice' : `only ${spareCount} spare built-in voice(s)`}, so the voices of the least-heard cast speaker(s) ${reused.map((p) => p.sharedWith).join(', ')} are shared too.`,
          );
        }
      }
    }
    if (pool.length === 0) {
      if (minors.length > 0) {
        notes.push(`${gender}: no built-in voice is free for ${minors.length} minor speaker(s): they keep the project voice (choose voices for them).`);
      }
      continue;
    }
    defaults[gender] = pool[0]!.voiceId;
    if (minors.length === 0) continue;
    assignments.push(...rotate(minors, pool, opts.adjacency, presence));
    // Every built-in was offered to a series: the ones no minor speaker took are not its pool.
    const used = byParts ? pool.filter((p) => p.speakers.length > 0) : pool;
    pools[gender] = { minorSpeakers: minors.length, size, voices: used, ...(byParts ? { byParts: parts } : {}) };
    notes.push(
      `${gender}: ${minors.length} minor speaker(s) share ${used.length} voice(s), about ${Math.round(minors.length / used.length)} each; ${
        presence ? 'speakers heard in the same parts, or who answer each other,' : 'speakers who answer each other'
      } get different voices where possible.`,
    );
    if (byParts) {
      notes.push(
        `${gender}: a series in ${parts} parts, so the minor speakers share every built-in voice (${used.length} used), the main speakers' among them: each voice goes to speakers not heard in the same parts where possible.`,
      );
    }
    if (presence) {
      const clashes = partClashes(used, presence);
      if (clashes.length > 0) {
        const shown = clashes
          .slice(0, 5)
          .map((c) => `part ${c.part} (${c.speakers.join(', ')} on "${c.voice}")`)
          .join('; ');
        notes.push(
          `${gender}: in ${clashes.length} part(s) two speakers heard there still share a voice: ${shown}${clashes.length > 5 ? `; ${clashes.length - 5} more` : ''}. A swap, or more voices of this gender, would part them.`,
        );
      }
    }
  }
  for (const s of soundalikes) {
    notes.push(`Built-in voice "${s.name}" is left out of shared use: it sounds like your cloned voice "${s.cloneName}" (${s.similarity.toFixed(2)}).`);
  }
  const unassigned = speakers.filter((s) => s.gender !== 'male' && s.gender !== 'female').map((s) => s.speakerId);
  if (unassigned.length > 0) notes.push(`${unassigned.length} speaker(s) of unknown gender keep the project voice (set them in the editor).`);
  return { assignments, defaults, unassigned, unconfirmed, notes, pools, soundalikes };
}

/**
 * A cloned voice's likely gender, from its print against built-in voices
 * whose gender is known: the mean of the best two similarities per gender.
 * Undefined when either gender has no reference or the two are too close to
 * call. Only a suggestion: the user confirms it (pitch alone misleads). Pure.
 */
export function suggestGender(
  print: readonly number[],
  refs: readonly { gender: CastGender; print: readonly number[] }[],
): { gender: CastGender; confidence: number } | undefined {
  const score = (g: CastGender): number | undefined => {
    const sims = refs
      .filter((r) => r.gender === g && r.print.length === print.length)
      .map((r) => cosine(print, r.print))
      .sort((a, b) => b - a)
      .slice(0, 2);
    return sims.length > 0 ? sims.reduce((a, b) => a + b, 0) / sims.length : undefined;
  };
  const m = score('male');
  const f = score('female');
  if (m === undefined || f === undefined) return undefined;
  const margin = Math.abs(m - f);
  if (margin < 0.03) return undefined;
  return { gender: f > m ? 'female' : 'male', confidence: Math.min(1, margin * 5) };
}
