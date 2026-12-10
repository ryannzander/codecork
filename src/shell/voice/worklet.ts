/**
 * Runs on the audio thread: takes what the microphone delivers, mixes it to one
 * channel at 16 kHz and hands it to the window in 40 ms blocks. Nothing here
 * waits on the window, so a busy page never makes the recording stutter.
 */
import { RATE } from "./protocol";
import { Resampler } from "./resample";

// The audio thread has its own globals, which the DOM typings do not describe.
declare const sampleRate: number;
declare function registerProcessor(name: string, ctor: new () => unknown): void;
declare class AudioWorkletProcessor {
  readonly port: MessagePort;
}

const BLOCK = (RATE * 40) / 1000;

class Capture extends AudioWorkletProcessor {
  private readonly resampler = new Resampler(sampleRate, RATE);
  private block = new Float32Array(BLOCK);
  private filled = 0;
  private running = true;

  constructor() {
    super();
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
      const n = Math.min(data.length - at, BLOCK - this.filled);
      this.block.set(data.subarray(at, at + n), this.filled);
      this.filled += n;
      at += n;
      if (this.filled === BLOCK) {
        this.port.postMessage(this.block, [this.block.buffer]);
        this.block = new Float32Array(BLOCK);
        this.filled = 0;
      }
    }
    return true;
  }
}

registerProcessor("codecork-capture", Capture);
