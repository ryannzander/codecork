/**
 * Turns audio at whatever rate the sound card runs into the 16 kHz the speech
 * model wants, a block at a time. A windowed-sinc low-pass keeps what is above
 * the new Nyquist frequency from folding back down into the speech band.
 */
const ZERO_CROSSINGS = 8;
const PHASES = 64;

export class Resampler {
  /** Input samples per output sample. */
  private readonly step: number;
  private readonly half: number;
  /** One row of filter taps per sub-sample offset. */
  private readonly taps: Float32Array;
  private readonly width: number;
  /** Input not fully used yet: the filter needs samples on both sides of every output. */
  private pending: Float32Array;
  /** Where the next output falls, measured in input samples from the start of `pending`. */
  private at: number;

  constructor(
    readonly from: number,
    readonly to: number,
  ) {
    this.step = from / to;
    // Going down, the filter is stretched so that it cuts at the new Nyquist frequency.
    const stretch = Math.max(1, this.step);
    this.half = Math.ceil(ZERO_CROSSINGS * stretch);
    this.width = this.half * 2 + 1;
    this.taps = new Float32Array(this.width * PHASES);
    for (let p = 0; p < PHASES; p++) {
      let sum = 0;
      for (let i = 0; i < this.width; i++) {
        const x = i - this.half - p / PHASES;
        const t = x / stretch;
        const sinc = Math.abs(t) < 1e-9 ? 1 : Math.sin(Math.PI * t) / (Math.PI * t);
        const window = Math.abs(x) >= this.half ? 0 : 0.5 + 0.5 * Math.cos((Math.PI * x) / this.half);
        const v = sinc * window;
        this.taps[p * this.width + i] = v;
        sum += v;
      }
      // Each row adds up to one, so a steady level comes out at the same level.
      for (let i = 0; i < this.width; i++) this.taps[p * this.width + i]! /= sum;
    }
    // Starts with silence behind the first sample.
    this.pending = new Float32Array(this.half);
    this.at = this.half;
  }

  process(input: Float32Array): Float32Array {
    if (this.from === this.to) return input.slice();
    const data = new Float32Array(this.pending.length + input.length);
    data.set(this.pending);
    data.set(input, this.pending.length);
    const out = new Float32Array(Math.max(0, Math.ceil((data.length - this.half - this.at) / this.step)));
    let n = 0;
    // One sample to spare on the right: an offset that rounds up borrows the next input sample.
    while (this.at + this.half + 1 < data.length) {
      let base = Math.floor(this.at);
      let phase = Math.round((this.at - base) * PHASES);
      if (phase === PHASES) {
        phase = 0;
        base += 1;
      }
      const row = phase * this.width;
      const first = base - this.half;
      let acc = 0;
      for (let i = 0; i < this.width; i++) acc += data[first + i]! * this.taps[row + i]!;
      out[n++] = acc;
      this.at += this.step;
    }
    const keepFrom = Math.max(0, Math.min(data.length, Math.floor(this.at) - this.half - 1));
    this.pending = data.slice(keepFrom);
    this.at -= keepFrom;
    return n === out.length ? out : out.subarray(0, n);
  }
}
