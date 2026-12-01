import { describe, expect, it } from 'vitest';

import { cosine, proposeCast, type CastSpeaker, type CastVoice } from './casting.js';
import { withSwaps } from './speakerCast.js';

const speaker = (speakerId: string, minutes: number, gender: CastSpeaker['gender'], f0Hz?: number, print?: number[]): CastSpeaker => ({
  speakerId,
  minutes,
  ...(gender ? { gender } : {}),
  ...(f0Hz ? { f0Hz } : {}),
  ...(print ? { print } : {}),
});
const profile = (voiceId: string, gender: 'male' | 'female', f0Hz: number, confirmed = true, print?: number[]): CastVoice => ({
  voiceId,
  name: voiceId,
  kind: 'profile',
  gender,
  genderConfirmed: confirmed,
  f0Hz,
  ...(print ? { print } : {}),
});
const preset = (voiceId: string, gender: 'male' | 'female', f0Hz: number): CastVoice => ({ voiceId, name: voiceId, kind: 'preset', gender, f0Hz });

describe('proposeCast', () => {
  it('gives the most-heard speakers the user\'s clones first, paired by pitch rank, the rest a default per gender', () => {
    const speakers = [
      speaker('SPEAKER_00', 120, 'male', 110),
      speaker('SPEAKER_01', 90, 'male', 160),
      speaker('SPEAKER_02', 40, 'female', 230),
      speaker('SPEAKER_03', 5, 'male', 130),
      speaker('SPEAKER_04', 2, 'unknown'),
      speaker('SPEAKER_05', 1, 'male', 140),
    ];
    const voices = [preset('builtin-m', 'male', 120), profile('vp_thien', 'male', 116), profile('vp_quan', 'male', 153), profile('vp_vy', 'female', 213)];
    const cast = proposeCast(speakers, voices);
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, a.voiceId]));
    // Two male clones for the two most-heard men, the lower voice to the lower speaker.
    expect(by['SPEAKER_00']).toBe('vp_thien');
    expect(by['SPEAKER_01']).toBe('vp_quan');
    expect(by['SPEAKER_02']).toBe('vp_vy');
    // The third man gets the built-in voice; the fourth is a minor speaker: he
    // never gets a clone (F4: 59 minor men spoke with the user's own voice),
    // but the least-heard cast speaker's built-in voice, shared. The unknown
    // one keeps the project voice.
    expect(by['SPEAKER_03']).toBe('builtin-m');
    expect(cast.assignments.find((a) => a.speakerId === 'SPEAKER_05')).toMatchObject({ by: 'pool', voiceId: 'builtin-m' });
    expect(cast.pools.male?.voices).toEqual([
      { voiceId: 'builtin-m', name: 'builtin-m', from: 'reused', sharedWith: 'SPEAKER_03', speakers: ['SPEAKER_05'], minutes: 1 },
    ]);
    expect(cast.unassigned).toEqual(['SPEAKER_04']);
    // A speaker detected later gets the pool's voice; no female voice is free
    // (her one voice is a clone of a main speaker's), so no default is offered.
    expect(cast.defaults).toEqual({ male: 'builtin-m' });
  });

  it("gives the user's lead voices, in their order, to the most-heard characters, never to a narrator (2026-11-27)", () => {
    const narrator = { ...speaker('SPEAKER_09', 100, 'male', 130), voiceOver: true };
    const speakers = [
      speaker('SPEAKER_00', 120, 'male', 110),
      narrator,
      speaker('SPEAKER_01', 90, 'male', 160),
      speaker('SPEAKER_02', 40, 'female', 230),
      speaker('SPEAKER_03', 30, 'female', 250),
    ];
    const voices = [
      profile('vp_my_voice', 'male', 116),
      profile('vp_dang_quan', 'male', 153),
      profile('vp_thien', 'male', 140),
      profile('vp_ha_my', 'female', 200),
      profile('vp_vy', 'female', 240),
      preset('builtin-m', 'male', 120),
    ];
    // The user's word: their own voice for the hero, Đăng Quân for the next man, Duyên Hà My for the first woman.
    const cast = proposeCast(speakers, voices, { leads: { male: ['vp_my_voice', 'vp_dang_quan'], female: ['vp_ha_my'] } });
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, [a.voiceId, a.by]]));
    expect(by['SPEAKER_00']).toEqual(['vp_my_voice', 'lead']);
    // The system voice is heard more than SPEAKER_01, yet takes neither a lead voice nor a clone.
    expect(by['SPEAKER_01']).toEqual(['vp_dang_quan', 'lead']);
    expect(by['SPEAKER_09']![0]).toBe('builtin-m');
    expect(by['SPEAKER_02']).toEqual(['vp_ha_my', 'lead']);
    expect(by['SPEAKER_03']![0]).toBe('vp_vy');
    expect(cast.notes).toContain('"vp_my_voice", your lead voice 1 for men, speaks for SPEAKER_00.');
    // A lead voice the project cannot use (another engine, an unconfirmed clone): left out, and said.
    const without = proposeCast(speakers.slice(0, 1), [profile('vp_thien', 'male', 116)], { leads: { male: ['vp_other_engine'] } });
    expect(without.assignments[0]?.voiceId).toBe('vp_thien');
    expect(without.notes.some((n) => n.startsWith('Lead voice vp_other_engine is not one this project can use'))).toBe(true);
  });

  it('gives lead voices and clones to the characters the sheet names, not an unnamed cluster heard more (Phong Thủy Thiên Sư, 2026-11-27)', () => {
    const speakers = [
      // The hero: three ids the sheet names, 79.6 min together.
      { ...speaker('SPEAKER_15', 79.6, 'male', 115), named: true },
      // A cluster of many soldiers and commanders the sheet does not name.
      speaker('SPEAKER_36', 18.4, 'male', 125),
      // Tổ Sư Gia, named: SPEAKER_63 and 13 together.
      { ...speaker('SPEAKER_63', 13.3, 'male', 105), named: true },
      speaker('SPEAKER_70', 5, 'male', 140),
    ];
    const voices = [profile('vp_my_voice', 'male', 116), profile('vp_dang_quan', 'male', 153), profile('vp_thien', 'male', 140), preset('builtin-m', 'male', 120), preset('builtin-n', 'male', 130)];
    const cast = proposeCast(speakers, voices, { leads: { male: ['vp_my_voice', 'vp_dang_quan'] } });
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, [a.voiceId, a.by]]));
    expect(by['SPEAKER_15']).toEqual(['vp_my_voice', 'lead']);
    expect(by['SPEAKER_63']).toEqual(['vp_dang_quan', 'lead']);
    // Neither the cluster nor the minor speaker takes the user's clone (vp_thien): built-in voices.
    expect(['builtin-m', 'builtin-n']).toContain(by['SPEAKER_36']![0]);
    expect(by['SPEAKER_70']![0]).not.toBe('vp_thien');
    // More lead voices than named men: the rest is not given to unnamed speakers, and said.
    const more = proposeCast(speakers, [...voices, profile('vp_extra', 'male', 120)], { leads: { male: ['vp_my_voice', 'vp_dang_quan', 'vp_extra'] } });
    expect(more.assignments.find((a) => a.voiceId === 'vp_extra')).toBeUndefined();
    expect(more.notes.some((n) => n.startsWith('"vp_extra": not used, as the character sheet names no more men'))).toBe(true);
    // Without a sheet naming anyone, talk time decides, as before.
    const unnamed = proposeCast(
      speakers.map(({ named: _n, ...s }) => s),
      voices,
      { leads: { male: ['vp_my_voice', 'vp_dang_quan'] } },
    );
    expect(unnamed.assignments.find((a) => a.speakerId === 'SPEAKER_36')).toMatchObject({ voiceId: 'vp_dang_quan', by: 'lead' });
  });

  it('gives a voice named for a speaker by hand to that speaker alone (Săn Yêu, 2026-11-27)', () => {
    const speakers = [speaker('SPEAKER_02', 40, 'female', 230), speaker('SPEAKER_15', 35, 'female', 205)];
    const voices = [profile('vp_ha_my', 'female', 200), profile('vp_vy', 'female', 240)];
    // Before: the pairing gave vp_ha_my to SPEAKER_15 (the fox demon, closest in pitch), the swap to SPEAKER_02 too.
    const pinned = withSwaps(proposeCast(speakers, voices, { pins: [{ speakerId: 'SPEAKER_02', voiceId: 'vp_ha_my' }] }), [{ speakerId: 'SPEAKER_02', voiceId: 'vp_ha_my' }], voices);
    const by = Object.fromEntries(pinned.assignments.map((a) => [a.speakerId, a.voiceId]));
    expect(by).toEqual({ SPEAKER_02: 'vp_ha_my', SPEAKER_15: 'vp_vy' });
  });

  it('never gives a narrator one of the clones, though it is heard most', () => {
    const cast = proposeCast(
      [{ ...speaker('SPEAKER_09', 100, 'male', 130), voiceOver: true }, speaker('SPEAKER_00', 50, 'male', 110)],
      [profile('vp_thien', 'male', 116), preset('builtin-m', 'male', 120)],
    );
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, a.voiceId]));
    expect(by).toEqual({ SPEAKER_00: 'vp_thien', SPEAKER_09: 'builtin-m' });
  });

  it('never casts a clone whose gender the user has not confirmed, and names it', () => {
    const cast = proposeCast([speaker('SPEAKER_00', 10, 'male', 150)], [profile('vp_bon', 'male', 170, false), preset('builtin-m', 'male', 120)]);
    expect(cast.unconfirmed).toEqual([{ voiceId: 'vp_bon', name: 'vp_bon' }]);
    expect(cast.assignments[0]!.voiceId).toBe('builtin-m');
  });

  it('pairs by voice print only when it beats chance by two standard deviations', () => {
    const e = (i: number): number[] => Array.from({ length: 4 }, (_, j) => (j === i ? 1 : 0));
    // Each speaker's print matches exactly one voice, against their pitch order.
    const speakers = [speaker('S0', 50, 'female', 200, e(0)), speaker('S1', 40, 'female', 250, e(1)), speaker('S2', 30, 'female', 300, e(2))];
    const voices = [profile('vA', 'female', 300, true, e(0)), profile('vB', 'female', 250, true, e(1)), profile('vC', 'female', 200, true, e(2))];
    const cast = proposeCast(speakers, voices);
    expect(cast.assignments.map((a) => [a.speakerId, a.voiceId, a.by])).toEqual([
      ['S0', 'vA', 'print'],
      ['S1', 'vB', 'print'],
      ['S2', 'vC', 'print'],
    ]);
    // Noise-level prints: pitch rank decides.
    const flat = [0.5, 0.5, 0.5, 0.5];
    const noisy = proposeCast(
      speakers.map((s) => ({ ...s, print: flat })),
      voices.map((v) => ({ ...v, print: flat })),
    );
    expect(noisy.assignments.map((a) => [a.speakerId, a.voiceId, a.by])).toEqual([
      ['S0', 'vC', 'pitch-rank'],
      ['S1', 'vB', 'pitch-rank'],
      ['S2', 'vA', 'pitch-rank'],
    ]);
  });

  it('computes cosine similarity, 0 for a missing print', () => {
    expect(cosine([1, 0], [1, 0])).toBeCloseTo(1);
    expect(cosine([1, 0], [0, 1])).toBeCloseTo(0);
    expect(cosine(undefined, [1])).toBe(0);
  });
});

describe('the minor speakers share a pool (F4)', () => {
  const unit = (i: number, dim = 40): number[] => Array.from({ length: dim }, (_, j) => (j === i ? 1 : 0));
  const femalePreset = (id: string, f0: number, print: number[]): CastVoice => ({ voiceId: id, name: id, kind: 'preset', gender: 'female', f0Hz: f0, print });

  it('sizes the pool clamp(ceil(minor / 10), 3, 6), or as the setting says (1..12)', async () => {
    const { minorPoolSize } = await import('./casting.js');
    expect([1, 5, 25, 30, 31, 59, 100].map((n) => minorPoolSize(n))).toEqual([3, 3, 3, 3, 4, 6, 6]);
    expect(minorPoolSize(59, 8)).toBe(8);
    expect(minorPoolSize(59, 40)).toBe(12);
    expect(minorPoolSize(59, 0)).toBe(6);
  });

  // The 27.8-hour series in miniature (its voices: 6 male clones + 14 male
  // built-ins, two of them soundalikes of a clone; 5 female clones + 11
  // female built-ins, one a soundalike; 79 men, 14 women).
  const series = (): { speakers: CastSpeaker[]; voices: CastVoice[] } => {
    const voices: CastVoice[] = [
      ...Array.from({ length: 6 }, (_, i) => profile(`m-clone${i}`, 'male', 100 + i * 15, true, unit(i))),
      ...Array.from({ length: 12 }, (_, i) => ({ ...preset(`m-builtin${i}`, 'male', 95 + i * 7), print: unit(10 + i) })),
      { ...preset('m-soundalike0', 'male', 115), print: unit(0) },
      { ...preset('m-soundalike1', 'male', 160), print: unit(1) },
      ...Array.from({ length: 5 }, (_, i) => profile(`f-clone${i}`, 'female', 180 + i * 20, true, unit(5 + i, 40).map((x, j) => (j === 30 + i ? 1 : x)))),
      ...Array.from({ length: 10 }, (_, i) => femalePreset(`f-builtin${i}`, 170 + i * 8, unit(22 + i))),
      femalePreset('f-soundalike', 230, unit(5 + 0, 40).map((x, j) => (j === 30 ? 1 : x))),
    ];
    const men = Array.from({ length: 79 }, (_, i) => speaker(`SPEAKER_${String(i).padStart(2, '0')}`, i < 18 ? 200 - i : 6 - i * 0.05, 'male', 90 + ((i * 13) % 80)));
    const women = Array.from({ length: 14 }, (_, i) => speaker(`SPEAKER_${String(79 + i).padStart(2, '0')}`, 150 - i, 'female', 170 + ((i * 11) % 90)));
    return { speakers: [...men, ...women], voices };
  };

  it('the series\' men: 59+ minor speakers on 6 voices, never a clone, the soundalikes left out', () => {
    const { speakers, voices } = series();
    const cast = proposeCast(speakers, voices);
    const by = new Map(cast.assignments.map((a) => [a.speakerId, a]));
    const men = speakers.filter((s) => s.gender === 'male');
    // A crowd shares a pool anyway: the soundalikes voice no one (they would
    // make a main character sound like the one a clone speaks for).
    const mains = men.slice(0, 18).map((s) => by.get(s.speakerId)!);
    expect(mains.filter((a) => a.voiceId.startsWith('m-clone'))).toHaveLength(6);
    expect(mains.filter((a) => a.voiceId.startsWith('m-builtin'))).toHaveLength(12);
    expect(cast.assignments.some((a) => a.voiceId.startsWith('m-soundalike'))).toBe(false);
    expect(cast.soundalikes.map((s) => [s.voiceId, s.cloneId])).toEqual([
      ['m-soundalike0', 'm-clone0'],
      ['m-soundalike1', 'm-clone1'],
      ['f-soundalike', 'f-clone0'],
    ]);
    // 61 minor men -> 6 voices; no built-in is spare, so the 6 least-heard cast men's voices are shared.
    const pool = cast.pools.male!;
    expect(pool).toMatchObject({ minorSpeakers: 61, size: 6 });
    expect(pool.voices.map((v) => v.from)).toEqual(Array(6).fill('reused'));
    expect(pool.voices.map((v) => v.sharedWith)).toEqual(['SPEAKER_17', 'SPEAKER_16', 'SPEAKER_15', 'SPEAKER_14', 'SPEAKER_13', 'SPEAKER_12']);
    expect(pool.voices.map((v) => v.speakers.length).sort()).toEqual([10, 10, 10, 10, 10, 11]);
    for (const s of men.slice(18)) {
      const a = by.get(s.speakerId)!;
      expect(a.by).toBe('pool');
      expect(a.voiceId).toMatch(/^m-builtin/);
    }
    expect(cast.defaults.male).toBe(pool.voices[0]!.voiceId);
    expect(cast.notes).toContain('male: 61 minor speaker(s) share 6 voice(s), about 10 each; speakers who answer each other get different voices where possible.');
    expect(cast.notes.join(' ')).toMatch(/no spare built-in voice, so the voices of the least-heard cast speaker\(s\) SPEAKER_17, .* are shared too/);
  });

  it('the series\' women: 5 clones + 9 built-ins cast, 2 left; the clean spare is the default, the soundalike never', () => {
    const { speakers, voices } = series();
    const cast = proposeCast(speakers, voices);
    const women = cast.assignments.filter((a) => a.voiceId.startsWith('f-'));
    expect(women).toHaveLength(14);
    expect(women.filter((a) => a.voiceId.startsWith('f-clone'))).toHaveLength(5);
    expect(women.some((a) => a.voiceId === 'f-soundalike')).toBe(false);
    expect(cast.pools.female).toBeUndefined();
    expect(cast.defaults.female).toBe('f-builtin9');
    expect(cast.notes.join(' ')).toMatch(/Built-in voice "f-soundalike" is left out of shared use: it sounds like your cloned voice "f-clone0" \(1.00\)/);
  });

  it('gives speakers who answer each other different pool voices', async () => {
    const { dialogueAdjacency } = await import('./casting.js');
    const voices = [preset('voice-1', 'male', 100), preset('voice-2', 'male', 120)];
    const speakers = [speaker('M1', 60, 'male', 100), speaker('M2', 50, 'male', 120), speaker('A', 10, 'male', 120), speaker('B', 9, 'male', 125), speaker('C', 8, 'male', 130), speaker('D', 7, 'male', 135)];
    // The two voices of the least-heard cast men, in rotation (fewest
    // speakers first, then least heard): A and D end up sharing one.
    const plain = proposeCast(speakers, voices, { minorVoices: 2 });
    const voiceOf = (c: ReturnType<typeof proposeCast>, id: string): string => c.assignments.find((a) => a.speakerId === id)!.voiceId;
    expect(plain.pools.male!.voices.map((v) => [v.voiceId, v.speakers])).toEqual([
      ['voice-2', ['A', 'D']],
      ['voice-1', ['B', 'C']],
    ]);
    // A and D answer each other: D takes the other voice.
    const lines = [
      { speakerId: 'A', startMs: 0, endMs: 1000 },
      { speakerId: 'D', startMs: 1200, endMs: 2000 },
      { speakerId: 'A', startMs: 2100, endMs: 3000 },
      { speakerId: 'D', startMs: 3100, endMs: 4000 },
    ];
    const talk = proposeCast(speakers, voices, { minorVoices: 2, adjacency: dialogueAdjacency(lines) });
    expect(voiceOf(talk, 'A')).not.toBe(voiceOf(talk, 'D'));
    // And a minor speaker who answers the cast speaker a pool voice belongs to avoids it too.
    const withMain = proposeCast(speakers, voices, {
      minorVoices: 2,
      adjacency: dialogueAdjacency([
        { speakerId: 'M2', startMs: 0, endMs: 1000 },
        { speakerId: 'A', startMs: 1100, endMs: 2000 },
      ]),
    });
    expect(voiceOf(withMain, 'A')).not.toBe(voiceOf(withMain, 'M2'));
  });

  it('counts the turns that follow each other closely, between two different speakers', async () => {
    const { dialogueAdjacency } = await import('./casting.js');
    const adj = dialogueAdjacency([
      { speakerId: 'A', startMs: 0, endMs: 1000 },
      { speakerId: 'A', startMs: 1100, endMs: 2000 },
      { startMs: 2100, endMs: 2500 },
      { speakerId: 'B', startMs: 2600, endMs: 3000 },
      { speakerId: 'C', startMs: 9000, endMs: 9500 },
    ]);
    expect(adj.get('A')?.get('B')).toBe(1);
    expect(adj.get('B')?.get('A')).toBe(1);
    expect(adj.get('B')?.get('C')).toBeUndefined(); // 6 s apart: not an exchange
    expect(adj.get('A')?.get('A')).toBeUndefined();
  });

  it('never spends a clone on the crowd unless the user picks one', () => {
    const voices = [profile('clone-a', 'male', 110), profile('clone-b', 'male', 150)];
    const speakers = [speaker('S0', 50, 'male', 110), speaker('S1', 40, 'male', 150), speaker('S2', 3, 'male', 130)];
    const auto = proposeCast(speakers, voices);
    expect(auto.assignments.find((a) => a.speakerId === 'S2')).toBeUndefined();
    expect(auto.pools.male).toBeUndefined();
    expect(auto.defaults.male).toBeUndefined();
    expect(auto.notes).toContain('male: no built-in voice is free for 1 minor speaker(s): they keep the project voice (choose voices for them).');
    const picked = proposeCast(speakers, voices, { minorPool: { male: ['clone-b', 'not-a-voice'] } });
    expect(picked.assignments.find((a) => a.speakerId === 'S2')).toMatchObject({ voiceId: 'clone-b', by: 'pool' });
    expect(picked.pools.male!.voices).toMatchObject([{ voiceId: 'clone-b', from: 'picked', sharedWith: 'S1' }]);
  });

  it('never shares a voice kept for one main character, even picked for the pool, nor makes it a default', () => {
    const mine = { ...profile('vp_mine', 'male', 120), name: 'Giọng của tôi', mainOnly: true };
    const voices = [mine, preset('builtin-a', 'male', 100), preset('builtin-b', 'male', 140)];
    const speakers = [speaker('S0', 50, 'male', 120), speaker('S1', 20, 'male', 100), speaker('S2', 3, 'male', 130), speaker('S3', 2, 'male', 135)];
    const cast = proposeCast(speakers, voices, { minorPool: { male: ['vp_mine', 'builtin-b'] } });
    // The most-heard speaker gets it, and nobody else.
    expect(cast.assignments.filter((a) => a.voiceId === 'vp_mine').map((a) => a.speakerId)).toEqual(['S0']);
    expect(cast.pools.male!.voices.map((v) => v.voiceId)).toEqual(['builtin-b']);
    expect(cast.defaults.male).toBe('builtin-b');
    expect(cast.notes).toContain('"Giọng của tôi" is kept for one main character: it is not one of the voices the minor speakers share.');
  });

  it('says which clones go unused when the sheet names no more characters of their gender (Thái Hư, finding #8)', () => {
    const speakers = [
      { ...speaker('SPEAKER_105', 30, 'female', 230), named: true },
      speaker('SPEAKER_12', 60, 'female', 220),
      speaker('SPEAKER_43', 20, 'female', 240),
    ];
    const voices = [profile('vp_dhm', 'female', 225), profile('vp_mai', 'female', 210), profile('vp_vy', 'female', 235), preset('builtin-f', 'female', 228), preset('builtin-g', 'female', 245)];
    const cast = proposeCast(speakers, voices, { leads: { female: ['vp_dhm'] } });
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, a.voiceId]));
    // The one named woman takes the lead voice; the unnamed groups, built-ins, never the clones.
    expect(by['SPEAKER_105']).toBe('vp_dhm');
    expect(['builtin-f', 'builtin-g']).toContain(by['SPEAKER_12']);
    expect(Object.values(by)).not.toContain('vp_mai');
    expect(cast.notes).toContain(
      '"vp_mai", "vp_vy": your cloned voice(s) not used, as the character sheet names no more women to give one. Speakers it does not name (they can be many people) are given built-in voices; name a character in the sheet (one entry per speaker id), or give a clone with a swap.',
    );
  });

  it('keeps a built-in that sounds like a clone out, even once the clone is given by hand (Trúc Ly, finding #8)', () => {
    const voices = [
      profile('vp_nho_ngot_ngao', 'female', 240, true, [1, 0, 0]),
      { ...preset('truc-ly', 'female', 238), print: [0.85, 0.53, 0] },
      { ...preset('thuc-doan', 'female', 230), print: [0, 0, 1] },
      { ...preset('doan-trang', 'female', 220), print: [0, 1, 0] },
    ];
    // A crowd: more women than voices, so a soundalike voices no main character.
    const speakers = [
      speaker('SPEAKER_33', 30, 'female', 240),
      speaker('SPEAKER_47', 25, 'female', 238),
      speaker('SPEAKER_12', 20, 'female', 230),
      speaker('SPEAKER_50', 3, 'female', 225),
      speaker('SPEAKER_51', 2, 'female', 222),
    ];
    const pins = [{ speakerId: 'SPEAKER_33', voiceId: 'vp_nho_ngot_ngao' }];
    const cast = withSwaps(proposeCast(speakers, voices, { pins }), pins, voices);
    const by = Object.fromEntries(cast.assignments.map((a) => [a.speakerId, a.voiceId]));
    expect(by['SPEAKER_33']).toBe('vp_nho_ngot_ngao');
    // Before: the pinned clone left the soundalike check and Trúc Ly voiced SPEAKER_47.
    expect(Object.entries(by).filter(([, v]) => v === 'truc-ly')).toEqual([]);
    expect(cast.soundalikes.map((s) => [s.voiceId, s.cloneId])).toEqual([['truc-ly', 'vp_nho_ngot_ngao']]);
  });

  it('gives the built-ins to a narrator first, then the named characters, before unnamed groups (Xuyên Không, finding #9)', () => {
    const named = (s: CastSpeaker): CastSpeaker => ({ ...s, named: true });
    const speakers = [
      // Unnamed groups left over from labelling by text, one of them a big
      // cluster of generic lines: heard more than a named man, still a group.
      speaker('SPEAKER_77', 25, 'male', 120),
      speaker('SPEAKER_71', 0.4, 'male', 130),
      // Named characters: no pitch, much more talk.
      named(speaker('SPEAKER_111', 19.9, 'male')),
      named(speaker('SPEAKER_112', 18.9, 'male')),
      // The narrator, heard little here: still a voice of its own.
      { ...named(speaker('SPEAKER_124', 0.5, 'male')), voiceOver: true },
      speaker('SPEAKER_90', 0.2, 'male', 140),
      speaker('SPEAKER_91', 0.1, 'male', 150),
    ];
    const voices = [preset('builtin-a', 'male', 100), preset('builtin-b', 'male', 120), preset('builtin-c', 'male', 140)];
    const cast = proposeCast(speakers, voices);
    const own = cast.assignments.filter((a) => a.by !== 'pool').map((a) => a.speakerId).sort();
    // Three built-ins: the narrator's, then the two named men's. The groups share the pool.
    expect(own).toEqual(['SPEAKER_111', 'SPEAKER_112', 'SPEAKER_124']);
    expect(cast.assignments.filter((a) => a.by === 'pool').map((a) => a.speakerId).sort()).toEqual(['SPEAKER_71', 'SPEAKER_77', 'SPEAKER_90', 'SPEAKER_91']);
  });

  it('casts a built-in that sounds like a clone only after the others', () => {
    const voices = [
      { ...preset('sounds-like-clone', 'male', 120), print: [1, 0, 0] },
      { ...preset('other', 'male', 125), print: [0, 0, 1] },
      profile('clone', 'male', 110, true, [0.99, 0.1, 0]),
    ];
    const cast = proposeCast([speaker('S0', 50, 'male', 110), speaker('S1', 40, 'male', 120)], voices);
    expect(cast.assignments.map((a) => [a.speakerId, a.voiceId])).toEqual([
      ['S0', 'clone'],
      ['S1', 'other'],
    ]);
    expect(cast.soundalikes.map((s) => s.voiceId)).toEqual(['sounds-like-clone']);
    // The spare soundalike is not even the default for a speaker found later.
    expect(cast.defaults.male).toBe('other');
  });
});

describe('a series shares voices between speakers of different parts (Tây Du Ký, finding #12)', () => {
  // Three parts. M1 is in all of them; every other man is in one.
  const parts = [
    { index: 1, startMs: 0, endMs: 600_000 },
    { index: 2, startMs: 600_000, endMs: 1_200_000 },
    { index: 3, startMs: 1_200_000, endMs: 1_800_000 },
  ];
  const minutesIn: Record<string, Partial<Record<1 | 2 | 3, number>>> = {
    M1: { 1: 10, 2: 10, 3: 10 },
    M2: { 1: 20 },
    M3: { 2: 18 },
    M4: { 3: 16 },
    M5: { 3: 15 },
    A: { 1: 3 },
    B: { 1: 2.5 },
    C: { 2: 2 },
    D: { 3: 1.5 },
    E: { 3: 1.2 },
    F: { 2: 1 },
  };
  // One line per speaker and part, as long as their time there.
  const lines = Object.entries(minutesIn).flatMap(([speakerId, byPart]) =>
    Object.entries(byPart).map(([part, minutes]) => {
      const startMs = parts[Number(part) - 1]!.startMs + 1000;
      return { speakerId, startMs, endMs: startMs + minutes! * 60_000 };
    }),
  );
  const speakers = Object.entries(minutesIn).map(([id, byPart], i) =>
    speaker(id, Object.values(byPart).reduce((a, b) => a + b!, 0), 'male', 100 + i * 3),
  );
  const voices = Array.from({ length: 5 }, (_, i) => preset(`v${i + 1}`, 'male', 100 + i * 10));

  /** Per part, the voices two speakers heard there share. */
  const sameVoiceInAPart = (cast: ReturnType<typeof proposeCast>): string[] => {
    const voiceOf = new Map(cast.assignments.map((a) => [a.speakerId, a.voiceId]));
    const out: string[] = [];
    for (const part of [1, 2, 3] as const) {
      const here = Object.keys(minutesIn).filter((id) => (minutesIn[id]![part] ?? 0) > 0);
      for (const [i, a] of here.entries()) {
        for (const b of here.slice(i + 1)) if (voiceOf.get(a) === voiceOf.get(b)) out.push(`part ${part}: ${a}+${b}`);
      }
    }
    return out;
  };

  it('counts each speaker per part, by where the line starts', async () => {
    const { seriesPresence } = await import('./casting.js');
    const presence = seriesPresence(
      [
        { speakerId: 'A', startMs: 590_000, endMs: 620_000 },
        { speakerId: 'A', startMs: 600_000, endMs: 630_000 },
        { speakerId: 'B', startMs: 5_000_000, endMs: 5_060_000 },
        { startMs: 0, endMs: 1000 },
      ],
      parts,
    );
    expect([...presence.get('A')!]).toEqual([
      [1, 0.5],
      [2, 0.5],
    ]);
    // Past the last part: in the last.
    expect([...presence.get('B')!]).toEqual([[3, 1]]);
  });

  it('takes every built-in voice and keeps the speakers of a part apart', async () => {
    const { dialogueAdjacency, seriesPresence } = await import('./casting.js');
    const presence = seriesPresence(lines, parts);
    // Before: a pool of 3 voices by turns alone, and part 3's M4 and E on one voice.
    const plain = proposeCast(speakers, voices, { adjacency: dialogueAdjacency(lines) });
    expect(plain.pools.male!.voices).toHaveLength(3);
    expect(sameVoiceInAPart(plain).length).toBeGreaterThan(0);

    const series = proposeCast(speakers, voices, { adjacency: dialogueAdjacency(lines), presence });
    expect(series.pools.male!.byParts).toBe(3);
    expect(sameVoiceInAPart(series)).toEqual([]);
    // M1 is in every part: nobody shares his voice.
    const m1 = series.assignments.find((a) => a.speakerId === 'M1')!.voiceId;
    expect(series.assignments.filter((a) => a.voiceId === m1).map((a) => a.speakerId)).toEqual(['M1']);
    expect(series.notes.some((n) => n.startsWith('male: a series in 3 parts, so the minor speakers share every built-in voice'))).toBe(true);
    expect(series.notes.some((n) => /two speakers heard there still share a voice/.test(n))).toBe(false);
  });

  it('names the parts where two speakers still share a voice', async () => {
    const { seriesPresence } = await import('./casting.js');
    // Two voices for eleven men: part clashes cannot all be avoided.
    const cast = proposeCast(speakers, voices.slice(0, 2), { presence: seriesPresence(lines, parts) });
    const note = cast.notes.find((n) => /two speakers heard there still share a voice/.test(n));
    expect(note).toMatch(/^male: in \d part\(s\) two speakers heard there still share a voice: part \d \(/);
  });

  it('keeps a pool the user sized, still kept apart by part', async () => {
    const { seriesPresence } = await import('./casting.js');
    const cast = proposeCast(speakers, voices, { presence: seriesPresence(lines, parts), minorVoices: 4 });
    expect(cast.pools.male!.voices).toHaveLength(4);
    expect(cast.pools.male!.byParts).toBeUndefined();
    expect(cast.notes.some((n) => /speakers heard in the same parts, or who answer each other,/.test(n))).toBe(true);
  });

  it('casts a one-part presence like a single video', async () => {
    const { dialogueAdjacency, seriesPresence } = await import('./casting.js');
    const one = seriesPresence(lines, [{ index: 1, startMs: 0, endMs: 1_800_000 }]);
    const adjacency = dialogueAdjacency(lines);
    expect(proposeCast(speakers, voices, { adjacency, presence: one })).toEqual(proposeCast(speakers, voices, { adjacency }));
  });
});

describe('suggestGender', () => {
  it('suggests the gender whose built-in voices the clone sounds closest to, and abstains when unsure', async () => {
    const { suggestGender } = await import('./casting.js');
    const refs = [
      { gender: 'male' as const, print: [1, 0, 0] },
      { gender: 'male' as const, print: [0.9, 0.1, 0] },
      { gender: 'female' as const, print: [0, 1, 0] },
      { gender: 'female' as const, print: [0.1, 0.9, 0] },
    ];
    expect(suggestGender([0.95, 0.05, 0], refs)?.gender).toBe('male');
    expect(suggestGender([0.05, 0.95, 0], refs)?.gender).toBe('female');
    expect(suggestGender([0.7, 0.7, 0], refs)).toBeUndefined();
    expect(suggestGender([1, 0, 0], refs.filter((r) => r.gender === 'male'))).toBeUndefined();
  });
});
