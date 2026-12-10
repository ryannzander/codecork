/**
 * Runs on the audio thread: takes what the microphone delivers, mixes it to one
 * channel at 16 kHz and hands it to the window in 40 ms blocks. Nothing here
 * waits on the window, so a busy page never makes the recording stutter.
 */
import { Resampler } from "./resample";

// The audio thread has its own globals, which the DOM typings do not describe.
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: new (options: never) => unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const BLOCK_MS = 40;

class Capture extends AudioWorkletProcessor {
  private readonly resampler: Resampler;
  private readonly size: number;
  private block: Float32Array;
  private filled = 0;
  private running = true;

  /** `rate` is what the window wants to receive; it is told here so this file stands on its own. */
  constructor(options: { processorOptions: { rate: number } }) {
    super();
    const rate = options.processorOptions.rate;
    this.resampler = new Resampler(sampleRate, rate);
    this.size = (rate * BLOCK_MS) / 1000;
    this.block = new Float32Array(this.size);
    this.port.onmessage = (e) => {
      if (e.data === "stop") this.running = false;
    };
  }

  process(inputs: Float32Array[][]): boolean {
    if (!this.running) return false;
    const channels = inputs[0];
    const first = channels?.[0];
    // Nothing connected yet, or the device went away: stay alive and wait.
    if (!channels || !first) return true;
    let mono = first;
    if (channels.length > 1) {
      mono = new Float32Array(first.length);
      for (const c of channels) for (let i = 0; i < mono.length; i++) mono[i]! += c[i]! / channels.length;
    }
    const data = this.resampler.process(mono);
    let at = 0;
    while (at < data.length) {
      const n = Math.min(data.length - at, this.size - this.filled);
      this.block.set(data.subarray(at, at + n), this.filled);
      this.filled += n;
      at += n;
      if (this.filled === this.size) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(this.size);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("codecork-capture", Capture);
