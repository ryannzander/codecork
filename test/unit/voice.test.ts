/**
 * The parts of dictation that are plain arithmetic: bringing the microphone's
 * audio to 16 kHz, finding where an utterance starts and stops, and tidying
 * what the speech model wrote. All the audio here is made up on the spot
 * (tones, hiss, clicks), so the same samples go in on every run.
 */
import { describe, expect, it } from "vitest";
import { cleanTranscript } from "../../src/shell/voice/clean";
import { MODEL_NAME, RATE } from "../../src/shell/voice/protocol";
import { Resampler } from "../../src/shell/voice/resample";
import { Segmenter, type Utterance } from "../../src/shell/voice/segmenter";

/** Hiss between -1 and 1 from a fixed seed: Math.random would make a failure impossible to repeat. */
function hiss(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 2 ** 31 - 1;
  };
}

const sine = (hz: number, rate: number, seconds: number, amp = 0.5): Float32Array => Float32Array.from({ length: Math.round(rate * seconds) }, (_, i) => amp * Math.sin((2 * Math.PI * hz * i) / rate));

function rms(a: Float32Array, from = 0, to = a.length): number {
  let s = 0;
  for (let i = from; i < to; i++) s += a[i]! * a[i]!;
  return Math.sqrt(s / (to - from));
}

/** The pitch of a pure tone, from how often it crosses zero going up. */
function pitch(a: Float32Array, rate: number): number {
  let crossings = 0;
  for (let i = 1; i < a.length; i++) if (a[i - 1]! < 0 && a[i]! >= 0) crossings++;
  return (crossings * rate) / a.length;
}

/** Feeds the resampler in blocks, as the audio thread does, and joins what comes out. */
function resample(r: Resampler, input: Float32Array, block = 128): Float32Array {
  const parts: Float32Array[] = [];
  for (let i = 0; i < input.length; i += block) parts.push(r.process(input.subarray(i, i + block)));
  const out = new Float32Array(parts.reduce((n, p) => n + p.length, 0));
  let at = 0;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
}

describe("resampler", () => {
  it.each([48000, 44100, 32000, 22050, 8000, 96000])("brings %i Hz to 16 kHz with pitch and level intact", (from) => {
    const out = resample(new Resampler(from, RATE), sine(1000, from, 2));
    // The first and last moments are the filter filling up and running out.
    const body = out.subarray(2000, out.length - 2000);
    expect(Math.abs(out.length - 2 * RATE)).toBeLessThanOrEqual(40);
    expect(out.every((v) => Number.isFinite(v))).toBe(true);
    expect(Math.abs(pitch(body, RATE) - 1000)).toBeLessThan(3);
    expect(Math.abs(rms(body) - 0.5 / Math.SQRT2)).toBeLessThan(0.01);
  });

  it("removes what is above the new range instead of folding it down", () => {
    // 12 kHz would turn up as a 4 kHz tone at 16 kHz if it were only dropped sample by sample.
    const above = resample(new Resampler(48000, RATE), sine(12000, 48000, 1));
    expect(rms(above, 2000, 14000)).toBeLessThan(0.005);
    const within = resample(new Resampler(48000, RATE), sine(6000, 48000, 1));
    expect(rms(within, 2000, 14000)).toBeGreaterThan(0.3);
  });

  it("hands back a copy when the rate is already right", () => {
    const input = sine(440, RATE, 0.1);
    const out = new Resampler(RATE, RATE).process(input);
    expect(out).toEqual(input);
    expect(out.buffer).not.toBe(input.buffer);
  });

  it("gives the same samples whatever the block size", () => {
    const tone = sine(700, 44100, 1);
    const small = resample(new Resampler(44100, RATE), tone, 128);
    const large = resample(new Resampler(44100, RATE), tone, 1000);
    const whole = resample(new Resampler(44100, RATE), tone, tone.length);
    for (const other of [large, whole]) {
      expect(Math.abs(small.length - other.length)).toBeLessThanOrEqual(1);
      let diff = 0;
      for (let i = 0; i < Math.min(small.length, other.length); i++) diff = Math.max(diff, Math.abs(small[i]! - other[i]!));
      expect(diff).toBeLessThan(1e-6);
    }
  });

  it("copes with empty and one-sample blocks", () => {
    const r = new Resampler(48000, RATE);
    expect(r.process(new Float32Array(0)).length).toBe(0);
    let made = 0;
    for (let i = 0; i < 4800; i++) made += r.process(Float32Array.of(0.25)).length;
    expect(Math.abs(made - 1600)).toBeLessThanOrEqual(20);
  });
});

// ---- the segmenter ----------------------------------------------------------------

const ROOM = 0.002;

/**
 * Something voice-like: a low tone with overtones in syllables, four a second, each followed by the short gap there
 * is between sounds in real speech. Without the gaps it would be one unbroken note, which nobody's talking is.
 */
function voice(out: Float32Array, fromS: number, seconds: number): void {
  const start = Math.round(fromS * RATE);
  for (let i = 0; i < Math.round(seconds * RATE); i++) {
    const t = i / RATE;
    const within = (t % 0.25) / 0.19;
    if (within >= 1) continue;
    const syllable = 0.4 + 0.6 * Math.sin(Math.PI * within);
    out[start + i]! += 0.2 * syllable * (Math.sin(2 * Math.PI * 140 * t) + 0.5 * Math.sin(2 * Math.PI * 280 * t) + 0.25 * Math.sin(2 * Math.PI * 420 * t));
  }
}

/** A quiet room for 1.5 s, a 4.3 s sentence, 1.6 s of quiet, a 2 s sentence, 4 s of quiet. */
function twoSentences(): Float32Array {
  const next = hiss(1);
  const out = Float32Array.from({ length: Math.round(13.4 * RATE) }, () => ROOM * next());
  voice(out, 1.5, 4.3);
  voice(out, 7.4, 2);
  return out;
}

function feed(seg: Segmenter, audio: Float32Array, block: number): Utterance[] {
  const done: Utterance[] = [];
  for (let i = 0; i < audio.length; i += block) done.push(...seg.push(audio.subarray(i, i + block)));
  return done;
}

const seconds = (u: Utterance | undefined): number => (u?.audio.length ?? 0) / RATE;

describe("segmenter", () => {
  const speech = twoSentences();

  it.each([640, 333, 16000])("hears two sentences as two utterances, fed %i samples at a time", (block) => {
    const seg = new Segmenter();
    const done = feed(seg, speech, block);
    expect(done.length).toBe(2);
    // Each comes with 300 ms from before its first sound and 240 ms of the pause after it.
    expect(Math.abs(seconds(done[0]) - (0.3 + 4.3 + 0.24))).toBeLessThan(0.1);
    expect(Math.abs(seconds(done[1]) - (0.3 + 2 + 0.24))).toBeLessThan(0.1);
    // Voiced is the syllables without the gaps between them.
    expect(done[0]!.voicedMs).toBeGreaterThan(3000);
    expect(done[0]!.voicedMs).toBeLessThanOrEqual(4300);
    expect(done[1]!.voicedMs).toBeGreaterThan(1400);
    expect(done[1]!.voicedMs).toBeLessThanOrEqual(2000);
    for (const u of done) {
      expect(u.cut).toBe(false);
      expect(u.peakDb).toBeGreaterThan(-20);
      expect(u.peakDb).toBeLessThan(0);
    }
    expect(seg.speaking).toBe(false);
    expect(seg.silentMs).toBeGreaterThan(2500);
  });

  it("gives the same utterances however the audio is chopped up", () => {
    const a = feed(new Segmenter(), speech, 640);
    const b = feed(new Segmenter(), speech, 333);
    expect(b.map((u) => u.audio.length)).toEqual(a.map((u) => u.audio.length));
    expect(b[0]!.audio).toEqual(a[0]!.audio);
    expect(b.map((u) => u.voicedMs)).toEqual(a.map((u) => u.voicedMs));
  });

  it("keeps the start of the sentence and reports progress while it is spoken", () => {
    const seg = new Segmenter();
    expect(seg.push(speech.subarray(0, 1.5 * RATE)).length).toBe(0);
    expect(seg.speaking).toBe(false);
    expect(seg.silentMs).toBe(1500);
    // Stops in the middle of a syllable.
    expect(seg.push(speech.subarray(1.5 * RATE, 2.9 * RATE)).length).toBe(0);
    expect(seg.speaking).toBe(true);
    expect(seg.silentMs).toBe(0);
    expect(seg.db).toBeGreaterThan(-40);
    // 300 ms of the room, then the voice: the first sound is not clipped.
    const sofar = seg.snapshot();
    expect(sofar.length).toBe(seg.length);
    expect(sofar.length).toBe(1.7 * RATE);
    expect(rms(sofar, 0, 0.3 * RATE)).toBeLessThan(0.01);
    expect(rms(sofar, 0.3 * RATE, 0.4 * RATE)).toBeGreaterThan(0.05);
    // Into the pause after the sentence, but not far enough to end it.
    seg.push(speech.subarray(2.9 * RATE, 6.2 * RATE));
    expect(seg.speaking).toBe(true);
    expect(seg.pauseMs).toBeGreaterThanOrEqual(400);
    expect(seg.pauseMs).toBeLessThan(500);
  });

  it("does not take a quiet room for speech", () => {
    const next = hiss(2);
    const seg = new Segmenter();
    expect(seg.push(Float32Array.from({ length: 20 * RATE }, () => ROOM * next())).length).toBe(0);
    expect(seg.speaking).toBe(false);
    expect(seg.silentMs).toBe(20000);
    // Nor digital silence, where there is nothing to measure at all.
    const dead = new Segmenter();
    expect(dead.push(new Float32Array(5 * RATE)).length).toBe(0);
    expect(dead.speaking).toBe(false);
  });

  it("does not take a click for speech", () => {
    const click = new Float32Array(3 * RATE);
    for (let i = RATE; i < RATE + 300; i++) click[i] = 0.8;
    const seg = new Segmenter();
    expect(seg.push(click).length).toBe(0);
    expect(seg.speaking).toBe(false);
  });

  it("drops a burst too short to be a word", () => {
    const next = hiss(3);
    const audio = Float32Array.from({ length: 4 * RATE }, () => ROOM * next());
    // 80 ms: long enough to start an utterance, too short to keep.
    voice(audio, 1, 0.08);
    const seg = new Segmenter();
    expect(feed(seg, audio, 640).length).toBe(0);
    expect(seg.speaking).toBe(false);
  });

  it("stops listening to a fan that has just been switched on", () => {
    // Steady noise that starts suddenly sounds like speech at first, then becomes the room.
    const next = hiss(4);
    const fan = Float32Array.from({ length: 40 * RATE }, (_, i) => (i < RATE ? 0 : 0.05 * next()));
    const seg = new Segmenter();
    const done = seg.push(fan);
    expect(done.length).toBeLessThanOrEqual(1);
    expect(seconds(done[0])).toBeLessThan(6);
    expect(seg.speaking).toBe(false);
    expect(seg.silentMs).toBeGreaterThan(20000);
  });

  it("cuts 70 s of non-stop talk into pieces of at most 28 s, in a breath, losing nothing", () => {
    const breathEvery = 3.1;
    const talk = Float32Array.from({ length: 70 * RATE }, (_, i) => {
      const t = i / RATE;
      // A 150 ms breath at the end of every 3.1 s.
      const breath = t % breathEvery > 2.95;
      return (breath ? 0.001 : 0.2) * Math.sin(2 * Math.PI * 220 * t) * (0.6 + 0.4 * Math.sin(2 * Math.PI * 3 * t));
    });
    const seg = new Segmenter();
    const pieces = feed(seg, talk, 640);
    expect(seg.speaking).toBe(true);
    const last = seg.flush();
    if (last) pieces.push(last);
    expect(pieces.map((u) => u.cut)).toEqual([true, true, false]);
    for (const u of pieces) expect(seconds(u)).toBeLessThanOrEqual(28);
    const total = pieces.reduce((n, u) => n + u.audio.length, 0);
    expect(Math.abs(total - talk.length)).toBeLessThan(0.4 * RATE);
    const cutAt = seconds(pieces[0]) % breathEvery;
    expect(cutAt > 2.9 || cutAt < 0.1).toBe(true);
    // The pieces are the talk itself, in order: the second starts where the first stopped.
    const first = pieces[0]!.audio.length;
    expect(pieces[1]!.audio.subarray(0, 1000)).toEqual(talk.subarray(first, first + 1000));
  });

  it("hands over what was said when the microphone is switched off mid-sentence", () => {
    const seg = new Segmenter();
    seg.push(speech.subarray(0, 3 * RATE));
    const part = seg.flush();
    expect(seconds(part ?? undefined)).toBeGreaterThan(1);
    expect(part!.cut).toBe(false);
    expect(seg.speaking).toBe(false);
    expect(seg.length).toBe(0);
    expect(seg.flush()).toBeNull();
  });

  it("starts afresh after a reset", () => {
    const seg = new Segmenter();
    seg.push(speech.subarray(0, 3 * RATE));
    seg.reset();
    expect(seg.speaking).toBe(false);
    expect(seg.length).toBe(0);
    expect(seg.silentMs).toBe(0);
    expect(seg.flush()).toBeNull();
    expect(feed(seg, speech.subarray(6 * RATE), 640).length).toBe(1);
  });

  it("follows its options", () => {
    // A 1.6 s pause is one utterance to a patient listener and two to the usual one.
    expect(feed(new Segmenter({ endSilenceMs: 2000 }), speech, 640).length).toBe(1);
    const short = feed(new Segmenter({ preRollMs: 0, tailMs: 0 }), speech, 640);
    expect(Math.abs(seconds(short[0]) - 4.3)).toBeLessThan(0.1);
    // Half the rate, half the samples for the same stretch of time.
    const half = Float32Array.from({ length: speech.length / 2 }, (_, i) => speech[i * 2]!);
    const slow = feed(new Segmenter({ rate: 8000 }), half, 320);
    expect(slow.length).toBe(2);
    expect(Math.abs(slow[0]!.audio.length / 8000 - 4.84)).toBeLessThan(0.1);
  });
});

// ---- tidying the transcript -------------------------------------------------------

describe("transcript cleaning", () => {
  const cases: [raw: string, want: string, voicedMs?: number][] = [
    [" Add a blue button to the header.", "Add a blue button to the header."],
    ["  hello   world  ", "Hello world"],
    [" [BLANK_AUDIO]", ""],
    ["[ Silence ]", ""],
    ["(silence)", ""],
    [" (upbeat music)", ""],
    ["*sighs*", ""],
    [" [MUSIC PLAYING] ♪ la la ♪", "La la"],
    [" Thank you.", "", 120],
    [" Thank you.", "Thank you.", 700],
    [" Thank you.", "Thank you."],
    [" Thanks for watching!", "", 2000],
    [" Thank you for watching.", "", 2000],
    [" you", "", 100],
    [" Okay.", "", 200],
    [" Okay.", "Okay.", 400],
    [".", ""],
    [" ...", ""],
    ["rename foo (the old one) to bar", "Rename foo (the old one) to bar"],
    ["use the * operator * here", "Use the * operator * here"],
    ["first sentence. second one? third!", "First sentence. Second one? Third!"],
    ["iPhone layout is broken. eBay too.", "iPhone layout is broken. eBay too."],
    ["npm install fails", "Npm install fails"],
    ["hello , world .", "Hello, world."],
    [" I I I I I I I I", "I"],
    [" the end. the end. the end. the end. the end.", "The end"],
    [">> Speaker one. >> two", "Speaker one. Two"],
    ["version 2.5 is out. e.g. this", "Version 2.5 is out. E.g. this"],
  ];

  const titled = cases.map(([raw, want, voicedMs]) => [`${JSON.stringify(raw)}${voicedMs === undefined ? "" : ` with ${voicedMs} ms of voice`} becomes ${JSON.stringify(want)}`, raw, want, voicedMs] as const);

  it.each(titled)("%s", (_title, raw, want, voicedMs) => {
    expect(cleanTranscript(raw, voicedMs === undefined ? {} : { voicedMs })).toBe(want);
  });

  it("leaves an already clean sentence as it is", () => {
    for (const [, want] of cases) expect(cleanTranscript(want)).toBe(want);
  });
});

describe("protocol", () => {
  it("names every model size and works at the model's rate", () => {
    expect(RATE).toBe(16000);
    expect(Object.keys(MODEL_NAME).sort()).toEqual(["base", "small", "tiny"]);
  });
});
