/**
 * Finds where the speaker starts and stops talking.
 *
 * Loudness is measured in 20 ms frames against a noise floor that follows the
 * room (the quietest moment of the last few seconds), so a noisy fan and a
 * silent studio both work. An utterance begins a little before the first loud
 * frame, so the first consonant is not clipped, and ends after a pause. Nothing
 * here knows about time other than by counting samples: feeding it audio late
 * or in bursts gives the same answer.
 */
export interface SegmenterOptions {
  rate: number;
  /** A pause this long ends the utterance. */
  endSilenceMs: number;
  /** Audio kept from before the first loud frame. */
  preRollMs: number;
  /** Pause kept at the end; the model is steadier with a little silence after the last word. */
  tailMs: number;
  /** The model hears at most 30 s at a time; longer speech is cut at a quiet moment before that. */
  maxMs: number;
  /** A burst with less speech than this is a click or a cough, not a word. */
  minVoicedMs: number;
}

export interface Utterance {
  audio: Float32Array;
  /** How much of it was louder than the room. */
  voicedMs: number;
  /** Loudest frame, in dB below full scale. */
  peakDb: number;
  /** Ended by the length limit; the speaker is still talking. */
  cut: boolean;
}

const FRAME_MS = 20;
const DEFAULTS: SegmenterOptions = { rate: 16000, endSilenceMs: 700, preRollMs: 300, tailMs: 240, maxMs: 28000, minVoicedMs: 140 };

/** How far above the room a frame must be to count as the start of speech, and to keep counting as speech. */
const START_ABOVE_FLOOR_DB = 12;
const STAY_BELOW_START_DB = 5;
/** Quieter than this is never speech, however silent the room. */
const QUIETEST_SPEECH_DB = -52;
const ASSUMED_FLOOR_DB = -60;
const FLOOR_MIN_DB = -75;
const FLOOR_MAX_DB = -38;
/** The floor is the quietest frame of the last FLOOR_SPANS half-seconds. */
const FLOOR_SPAN_FRAMES = 25;
const FLOOR_SPANS = 6;
/** Loud frames in a row that start an utterance. */
const START_FRAMES = 3;

export class Segmenter {
  private readonly o: SegmenterOptions;
  private readonly frame: number;
  /** Samples that do not fill a frame yet. */
  private rest = new Float32Array(0);
  private preRoll: { frame: Float32Array; db: number }[] = [];
  /** The utterance being spoken, and one loudness value and one voiced flag per frame of it. */
  private audio: Float32Array;
  private used = 0;
  private dbs: number[] = [];
  private voiced: boolean[] = [];
  private loudRun = 0;
  private quietRun = 0;
  private idleFrames = 0;
  /** Until the room has been heard for a few seconds it is taken to be a quiet one, so speech that starts at once is caught. */
  private spans: number[] = [ASSUMED_FLOOR_DB];
  private spanMin = 0;
  private spanCount = 0;
  private _speaking = false;
  private _db = -100;

  constructor(opts: Partial<SegmenterOptions> = {}) {
    this.o = { ...DEFAULTS, ...opts };
    this.frame = Math.round((this.o.rate * FRAME_MS) / 1000);
    this.audio = new Float32Array(this.frame * Math.ceil((this.o.maxMs + 2000) / FRAME_MS));
  }

  /** Someone is mid-utterance. */
  get speaking(): boolean {
    return this._speaking;
  }
  /** Loudness of the latest frame, in dB below full scale. */
  get db(): number {
    return this._db;
  }
  /** Length of the utterance so far, in samples. */
  get length(): number {
    return this.used;
  }
  /** How long the speaker has been quiet inside the current utterance. */
  get pauseMs(): number {
    return this._speaking ? this.quietRun * FRAME_MS : 0;
  }
  /** How long it has been since anyone said anything. */
  get silentMs(): number {
    return this._speaking ? 0 : this.idleFrames * FRAME_MS;
  }

  /** A copy of the utterance so far, for a first guess at what is being said. */
  snapshot(): Float32Array {
    return this.audio.slice(0, this.used);
  }

  /** Takes more audio; gives back the utterances it completed. */
  push(samples: Float32Array): Utterance[] {
    const done: Utterance[] = [];
    let data = samples;
    if (this.rest.length) {
      data = new Float32Array(this.rest.length + samples.length);
      data.set(this.rest);
      data.set(samples, this.rest.length);
    }
    let at = 0;
    for (; at + this.frame <= data.length; at += this.frame) {
      const out = this.step(data.subarray(at, at + this.frame));
      if (out) done.push(out);
    }
    this.rest = data.slice(at);
    return done;
  }

  /** Ends the current utterance now (the microphone was switched off mid-sentence). */
  flush(): Utterance | null {
    if (!this._speaking) return null;
    return this.finish(this.dbs.length, false);
  }

  reset(): void {
    this.rest = new Float32Array(0);
    this.preRoll = [];
    this.clear();
    this.idleFrames = 0;
  }

  private clear(): void {
    this.used = 0;
    this.dbs = [];
    this.voiced = [];
    this.loudRun = 0;
    this.quietRun = 0;
    this._speaking = false;
  }

  private step(frame: Float32Array): Utterance | null {
    let sum = 0;
    for (let i = 0; i < frame.length; i++) sum += frame[i]! * frame[i]!;
    const db = 10 * Math.log10(sum / frame.length + 1e-12);
    this._db = db;
    const start = Math.max(this.floor(db) + START_ABOVE_FLOOR_DB, QUIETEST_SPEECH_DB);

    if (!this._speaking) {
      this.preRoll.push({ frame: frame.slice(), db });
      const keep = Math.ceil(this.o.preRollMs / FRAME_MS) + START_FRAMES;
      if (this.preRoll.length > keep) this.preRoll.shift();
      this.idleFrames++;
      this.loudRun = db > start ? this.loudRun + 1 : 0;
      if (this.loudRun < START_FRAMES) return null;
      this._speaking = true;
      this.quietRun = 0;
      for (const [i, f] of this.preRoll.entries()) this.append(f.frame, f.db, i >= this.preRoll.length - START_FRAMES);
      this.preRoll = [];
      this.idleFrames = 0;
      return null;
    }

    const loud = db > start - STAY_BELOW_START_DB;
    this.append(frame, db, loud);
    this.quietRun = loud ? 0 : this.quietRun + 1;
    if (this.quietRun * FRAME_MS >= this.o.endSilenceMs) {
      // Drop most of the closing pause, keep a little.
      const drop = Math.max(0, this.quietRun - Math.ceil(this.o.tailMs / FRAME_MS));
      return this.finish(this.dbs.length - drop, false);
    }
    if (this.dbs.length * FRAME_MS >= this.o.maxMs) return this.finish(this.quietestRecentFrame(), true);
    return null;
  }

  private append(frame: Float32Array, db: number, voiced: boolean): void {
    this.audio.set(frame, this.used);
    this.used += frame.length;
    this.dbs.push(db);
    this.voiced.push(voiced);
  }

  /** The room's own loudness: the quietest frame of the last three seconds. */
  private floor(db: number): number {
    if (this.spanCount === 0 || db < this.spanMin) this.spanMin = db;
    if (++this.spanCount >= FLOOR_SPAN_FRAMES) {
      this.spans.push(this.spanMin);
      if (this.spans.length > FLOOR_SPANS) this.spans.shift();
      this.spanCount = 0;
    }
    let min = this.spanCount ? this.spanMin : Infinity;
    for (const s of this.spans) if (s < min) min = s;
    return Math.min(FLOOR_MAX_DB, Math.max(FLOOR_MIN_DB, min));
  }

  /** Where to cut an utterance that has run too long: the quietest tenth of a second in its last six. */
  private quietestRecentFrame(): number {
    const span = 5;
    const end = this.dbs.length - 15;
    const from = Math.max(span, end - 300);
    let best = end;
    let bestSum = Infinity;
    for (let i = from; i <= end; i++) {
      let s = 0;
      for (let k = i - span; k < i; k++) s += this.dbs[k]!;
      if (s < bestSum) {
        bestSum = s;
        best = i - Math.floor(span / 2);
      }
    }
    return best;
  }

  /** Hands out the first `frames` frames; whatever follows stays as the start of the next utterance. */
  private finish(frames: number, cut: boolean): Utterance | null {
    const samples = frames * this.frame;
    let voicedFrames = 0;
    let peak = -100;
    for (let i = 0; i < frames; i++) {
      if (this.voiced[i]) voicedFrames++;
      if (this.dbs[i]! > peak) peak = this.dbs[i]!;
    }
    const out: Utterance = { audio: this.audio.slice(0, samples), voicedMs: voicedFrames * FRAME_MS, peakDb: peak, cut };
    if (cut) {
      this.audio.copyWithin(0, samples, this.used);
      this.used -= samples;
      this.dbs = this.dbs.slice(frames);
      this.voiced = this.voiced.slice(frames);
    } else {
      this.clear();
      this.idleFrames = 0;
    }
    return out.voicedMs >= this.o.minVoicedMs ? out : null;
  }
}
