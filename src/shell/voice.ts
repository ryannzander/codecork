/**
 * Dictation: speak, and the words appear in the message box.
 *
 * Everything runs on this computer. The microphone is read by a small audio
 * worklet, this file decides where sentences start and stop, and a worker
 * running a speech model writes them down. The only thing ever fetched is the
 * model itself, once.
 *
 * This file is loaded the first time the microphone button is used, so none of
 * it is paid for at startup.
 */
import { toast } from "./menu";
import { state } from "./store";
import { cleanTranscript } from "./voice/clean";
import { MODEL_NAME, RATE, type FailureKind, type FromWorker, type ModelSize, type TestSwitch, type ToWorker } from "./voice/protocol";
import { Segmenter, type Utterance } from "./voice/segmenter";

export interface DictationOptions {
  /** Text recognised so far for the sentence being spoken. It may change; an empty string takes it away. */
  onPartial(text: string): void;
  /** A finished piece of text to insert. */
  onFinal(text: string): void;
  onState(state: "idle" | "loading" | "listening" | "transcribing" | "error", detail?: string): void;
  /** How loud the microphone is right now, from 0 (silence) to 1, while listening. */
  onLevel?(level: number): void;
  /** How much of the speech model has been downloaded, from 0 to 1; null when nothing is downloading. */
  onProgress?(fraction: number | null): void;
}

const WORKER_URL = "/shell/voice-worker.js";
const WORKLET_URL = "/shell/voice-worklet.js";

/** The model stays in memory this long after the last use, so the next sentence starts at once. */
const KEEP_WARM_MS = 5 * 60_000;
/** Nobody has said anything for this long: the microphone is switched off. */
const GIVE_UP_AFTER_SILENCE_MS = 60_000;
/** While someone is talking, what they said so far is written down again this often. */
const FIRST_GUESS_AFTER_S = 1;
const GUESS_EVERY_S = 1.2;
/** A pause this long probably ends the sentence: no new guess, the engine stays free for the final text. */
const PAUSE_BEFORE_END_MS = 300;
/** More speech than this waiting to be written down means the computer cannot keep up. */
const BACKLOG_LIMIT_S = 60;
/** A model that takes longer than this to arrive is coming from the network, not from the browser's cache. */
const DOWNLOAD_AFTER_MS = 1200;

type Problem = FailureKind | "crash" | "cancelled" | "slow" | "denied" | "no-mic" | "mic-busy" | "mic-lost" | "unsupported";

class VoiceError extends Error {
  constructor(
    readonly problem: Problem,
    message: string = problem,
  ) {
    super(message);
  }
}

/** What the user is told. Never the raw error: those are about tensors and sockets. */
function explain(problem: Problem, model: ModelSize): string {
  switch (problem) {
    case "denied":
      if (!state.desktop) return "The microphone is blocked for this page. Click the icon at the left of the address bar, allow the microphone, then try again.";
      if (state.platform === "mac") return "CodeCork is not allowed to use the microphone. Turn it on in System Settings → Privacy & Security → Microphone, then try again.";
      if (state.platform === "win") return "CodeCork is not allowed to use the microphone. Turn on microphone access for desktop apps in Settings → Privacy & security → Microphone, then try again.";
      return "CodeCork is not allowed to use the microphone. Allow it in your system's privacy settings, then try again.";
    case "no-mic":
      return "No microphone was found. Plug one in and try again.";
    case "mic-busy":
      return "The microphone could not be started. Another app may be using it; if not, unplug it and plug it back in.";
    case "mic-lost":
      return "The microphone was disconnected.";
    case "unsupported":
      return "Dictation cannot reach a microphone in this window.";
    case "download":
      return "The speech model could not be downloaded. Dictation needs the internet the first time; after that it works offline.";
    case "memory":
      return model === "tiny"
        ? "There is not enough free memory for dictation. Close something and try again."
        : `There is not enough free memory for the ${MODEL_NAME[model]} speech model. Pick a smaller one in Settings → Dictation.`;
    case "slow":
      return model === "tiny"
        ? "Dictation could not keep up on this computer, so it stopped listening."
        : "Dictation could not keep up on this computer, so it stopped listening. A smaller speech model (Settings → Dictation) is faster.";
    case "crash":
      return "Dictation stopped unexpectedly. Click the microphone to try again.";
    default:
      return "Dictation ran into a problem. Click the microphone to try again.";
  }
}

// ---- the engine: one worker, one model, shared by every message box -------------------

interface Pending {
  resolve(text: string): void;
  reject(err: VoiceError): void;
}

class Engine {
  private worker: Worker | null = null;
  private model: ModelSize | null = null;
  private loaded = false;
  private ready: Promise<void> | null = null;
  private settle: { resolve(): void; reject(err: VoiceError): void } | null = null;
  private jobs = new Map<number, Pending>();
  private nextJob = 1;
  private coolDown = 0;
  private onProgress: ((loaded: number, total: number) => void) | null = null;

  /** Resolves once `model` is in memory. Loading the same model twice is the same wait. */
  load(model: ModelSize, onProgress: (loaded: number, total: number) => void): Promise<void> {
    clearTimeout(this.coolDown);
    this.onProgress = onProgress;
    if (this.worker && this.model === model && this.ready) return this.ready;
    this.kill();
    const worker = new Worker(WORKER_URL, { type: "module", name: "codecork-voice" });
    this.worker = worker;
    this.model = model;
    this.ready = new Promise<void>((resolve, reject) => (this.settle = { resolve, reject }));
    // Whoever asked has usually moved on by the time a cancelled load is rejected.
    this.ready.catch(() => undefined);
    worker.onmessage = (e: MessageEvent<FromWorker>) => this.receive(worker, e.data);
    worker.onerror = (e) => {
      e.preventDefault();
      this.broken(worker, new VoiceError("crash", e.message || "the speech worker failed"));
    };
    worker.onmessageerror = () => this.broken(worker, new VoiceError("crash", "unreadable message from the speech worker"));
    const test = (globalThis as { __codecorkVoiceTest?: TestSwitch }).__codecorkVoiceTest;
    this.post({ type: "load", model, ...(test ? { test } : {}) });
    return this.ready;
  }

  /** One transcription. The worker takes them in order. */
  transcribe(audio: Float32Array): Promise<string> {
    if (!this.worker) return Promise.reject(new VoiceError("crash", "the speech worker is gone"));
    const id = this.nextJob++;
    return new Promise<string>((resolve, reject) => {
      this.jobs.set(id, { resolve, reject });
      this.post({ type: "transcribe", id, audio }, [audio.buffer]);
    });
  }

  /** Stops a download that is still going. A model that is already in memory stays. */
  cancelLoad(): void {
    if (this.worker && !this.loaded) this.kill();
  }

  /** Nobody is dictating: keep the model for a while, then give the memory back. */
  rest(): void {
    clearTimeout(this.coolDown);
    if (this.worker) this.coolDown = window.setTimeout(() => this.kill(), KEEP_WARM_MS);
  }

  kill(reason = new VoiceError("cancelled")): void {
    clearTimeout(this.coolDown);
    const worker = this.worker;
    if (!worker) return;
    worker.onmessage = worker.onerror = worker.onmessageerror = null;
    worker.terminate();
    this.worker = null;
    this.model = null;
    this.loaded = false;
    this.ready = null;
    this.settle?.reject(reason);
    this.settle = null;
    for (const job of this.jobs.values()) job.reject(reason);
    this.jobs.clear();
  }

  private post(message: ToWorker, transfer: Transferable[] = []): void {
    this.worker?.postMessage(message, transfer);
  }

  private broken(worker: Worker, err: VoiceError): void {
    if (worker === this.worker) this.kill(err);
  }

  private receive(worker: Worker, m: FromWorker): void {
    if (worker !== this.worker) return;
    if (m.type === "progress") {
      this.onProgress?.(m.loaded, m.total);
    } else if (m.type === "ready") {
      this.loaded = true;
      this.settle?.resolve();
      this.settle = null;
    } else if (m.type === "failed") {
      // A fresh worker next time: a half-loaded model is of no use.
      this.kill(new VoiceError(m.kind, m.message));
    } else if (m.type === "result") {
      this.jobs.get(m.id)?.resolve(m.text);
      this.jobs.delete(m.id);
    } else {
      this.jobs.get(m.id)?.reject(new VoiceError(m.kind, m.message));
      this.jobs.delete(m.id);
    }
  }
}

const engine = new Engine();

// ---- the microphone -----------------------------------------------------------------

interface Microphone {
  /** Lets go of the device at once; the system's "microphone in use" sign goes off. */
  close(): void;
}

function micProblem(err: unknown): VoiceError {
  if (err instanceof VoiceError) return err;
  const name = (err as { name?: string } | null)?.name ?? "";
  const message = (err as { message?: string } | null)?.message ?? String(err);
  if (name === "NotAllowedError" || name === "SecurityError" || name === "PermissionDeniedError") return new VoiceError("denied", message);
  if (name === "NotFoundError" || name === "OverconstrainedError" || name === "DevicesNotFoundError") return new VoiceError("no-mic", message);
  return new VoiceError("mic-busy", message);
}

/** True when the answer is already known to be no, so nothing is downloaded for a microphone that may not be used. */
async function micRefused(): Promise<boolean> {
  try {
    return (await navigator.permissions.query({ name: "microphone" as PermissionName })).state === "denied";
  } catch {
    return false;
  }
}

async function openMicrophone(onAudio: (block: Float32Array) => void, onLost: () => void): Promise<Microphone> {
  if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === "undefined") throw new VoiceError("unsupported");
  let stream: MediaStream;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true } });
  } catch (err) {
    throw micProblem(err);
  }
  const release = (): void => {
    for (const track of stream.getTracks()) track.stop();
  };

  /** Wires the stream to the worklet in one audio context; `rate` asks the browser to do the resampling. */
  const wire = async (rate?: number): Promise<Microphone> => {
    const context = new AudioContext(rate ? { sampleRate: rate, latencyHint: "interactive" } : { latencyHint: "interactive" });
    try {
      await context.audioWorklet.addModule(WORKLET_URL);
      const source = context.createMediaStreamSource(stream);
      const node = new AudioWorkletNode(context, "codecork-capture", { numberOfInputs: 1, numberOfOutputs: 0, channelCount: 1, channelCountMode: "explicit", processorOptions: { rate: RATE } });
      node.port.onmessage = (e: MessageEvent<Float32Array>) => onAudio(e.data);
      source.connect(node);
      // Not awaited: a browser that wants a click first would leave this hanging, and the click has already happened.
      if (context.state === "suspended") void context.resume().catch(() => undefined);
      return {
        close: () => {
          node.port.onmessage = null;
          node.port.postMessage("stop");
          source.disconnect();
          release();
          void context.close().catch(() => undefined);
        },
      };
    } catch (err) {
      void context.close().catch(() => undefined);
      throw err;
    }
  };

  try {
    let mic: Microphone;
    try {
      mic = await wire(RATE);
    } catch {
      // Some browsers will not run a context at a rate the sound card does not have; the worklet resamples instead.
      mic = await wire();
    }
    for (const track of stream.getAudioTracks()) track.addEventListener("ended", onLost);
    return mic;
  } catch (err) {
    release();
    throw micProblem(err);
  }
}

// ---- one dictation per message box --------------------------------------------------

/** Only one message box listens at a time. */
let listening: { stop(): void } | null = null;

export function createDictation(opts: DictationOptions): { toggle(): void; stop(): void } {
  type Phase = "idle" | "loading" | "listening" | "finishing";
  let phase: Phase = "idle";
  /** Goes up every time dictation starts or stops, so work begun earlier knows it is no longer wanted. */
  let run = 0;
  let mic: Microphone | null = null;
  let model: ModelSize = "base";
  const segmenter = new Segmenter({ rate: RATE });
  /** Finished utterances waiting to be written down, oldest first. */
  let finals: Utterance[] = [];
  /** Counts utterances, so a guess about an earlier one is recognised as stale. */
  let utterance = 0;
  let guessedAt = 0;
  let working = false;
  let overloaded = false;

  const closeMic = (): void => {
    mic?.close();
    mic = null;
    opts.onLevel?.(0);
  };

  /** Leaves whatever was going on. Everything still in flight sees a new `run` and gives up. */
  const leave = (): void => {
    run++;
    closeMic();
    const wasLoading = phase === "loading";
    phase = "idle";
    finals = [];
    working = false;
    segmenter.reset();
    if (wasLoading) engine.cancelLoad();
    engine.rest();
    opts.onProgress?.(null);
    if (listening === api) listening = null;
  };

  const fail = (err: unknown): void => {
    const problem: Problem = err instanceof VoiceError ? err.problem : "other";
    leave();
    // The engine was taken away on purpose (another message box started loading a different model): not a failure.
    if (problem === "cancelled") {
      opts.onState("idle");
      return;
    }
    // After a crash or a failed allocation the worker is in an unknown state: start a new one next time.
    if (problem === "crash" || problem === "memory" || problem === "other") engine.kill();
    opts.onState("error", explain(problem, model));
  };

  const start = async (): Promise<void> => {
    if (listening && listening !== api) listening.stop();
    listening = api;
    const mine = ++run;
    phase = "loading";
    overloaded = false;
    model = state.settings.voiceModel;
    opts.onState("loading");
    try {
      if (await micRefused()) throw new VoiceError("denied");
      if (mine !== run) return;

      const began = Date.now();
      await engine.load(model, (loaded, total) => {
        // A model that is already on this computer loads in a blink; only a real download is worth reporting.
        if (mine !== run || total <= 0 || Date.now() - began < DOWNLOAD_AFTER_MS) return;
        const fraction = Math.min(1, loaded / total);
        // Everything has arrived; what is left is starting the model up.
        if (fraction >= 1) {
          opts.onProgress?.(null);
          opts.onState("loading");
          return;
        }
        opts.onProgress?.(fraction);
        opts.onState("loading", `Downloading the speech model (${Math.max(1, Math.round(total / 1e6))} MB, one time)… ${Math.floor(fraction * 100)}%`);
      });
      if (mine !== run) return;
      opts.onProgress?.(null);

      const opened = await openMicrophone(
        (block) => mine === run && heard(block),
        () => {
          if (mine !== run || phase !== "listening") return;
          // Unplugged mid-sentence: say so, and still write down what was heard.
          toast(explain("mic-lost", model), { bad: true, ms: 6000 });
          finish();
        },
      );
      if (mine !== run) {
        opened.close();
        return;
      }
      mic = opened;
      segmenter.reset();
      finals = [];
      guessedAt = 0;
      working = false;
      phase = "listening";
      opts.onState("listening");
    } catch (err) {
      if (mine === run) fail(err);
    }
  };

  /** A block of audio from the microphone. */
  const heard = (block: Float32Array): void => {
    if (phase !== "listening") return;
    for (const done of segmenter.push(block)) enqueue(done);
    if (phase !== "listening") return;
    // -60 dB is a quiet room and -15 dB a raised voice: the meter spans the two.
    opts.onLevel?.(Math.min(1, Math.max(0, (segmenter.db + 60) / 45)));
    if (segmenter.silentMs >= GIVE_UP_AFTER_SILENCE_MS) {
      toast("Dictation stopped after a minute of silence.");
      finish();
      return;
    }
    pump();
  };

  const enqueue = (done: Utterance): void => {
    utterance++;
    guessedAt = 0;
    finals.push(done);
    let waiting = finals.reduce((n, u) => n + u.audio.length, 0);
    // Words are lost either way once the computer is this far behind; better to stop and say so than to fill memory.
    while (waiting > BACKLOG_LIMIT_S * RATE && finals.length > 1) {
      waiting -= finals.shift()!.audio.length;
      overloaded = true;
    }
    if (overloaded && phase === "listening") {
      // Said now, not after the backlog: the microphone going off by itself needs an explanation.
      toast(explain("slow", model), { bad: true, ms: 8000 });
      finish();
    }
  };

  /** Stops listening and writes down what is still waiting. */
  const finish = (): void => {
    closeMic();
    const last = segmenter.flush();
    phase = "finishing";
    if (last) enqueue(last);
    if (finals.length || working) opts.onState("transcribing");
    pump();
  };

  const settle = (): void => {
    leave();
    opts.onState("idle");
  };

  /** Gives the engine its next piece of work, if it is free: waiting sentences first, then a guess at the current one. */
  const pump = (): void => {
    if (working) return;
    const mine = run;
    const next = finals.shift();
    if (next) {
      working = true;
      engine.transcribe(next.audio).then(
        (raw) => {
          if (mine !== run) return;
          working = false;
          const text = cleanTranscript(raw, { voicedMs: next.voicedMs });
          // Nothing worth keeping: take away the guess that was standing in for it.
          if (text) opts.onFinal(text);
          else opts.onPartial("");
          pump();
        },
        (err) => mine === run && fail(err),
      );
      return;
    }
    if (phase === "finishing") {
      settle();
      return;
    }
    if (phase !== "listening" || !segmenter.speaking || segmenter.pauseMs >= PAUSE_BEFORE_END_MS) return;
    const length = segmenter.length;
    if (length < FIRST_GUESS_AFTER_S * RATE || length - guessedAt < GUESS_EVERY_S * RATE) return;
    guessedAt = length;
    working = true;
    const about = utterance;
    engine.transcribe(segmenter.snapshot()).then(
      (raw) => {
        if (mine !== run) return;
        working = false;
        // The sentence may have ended while this was being worked out; its final text is on the way.
        if (about === utterance && phase === "listening") {
          const text = cleanTranscript(raw);
          if (text) opts.onPartial(text);
        }
        pump();
      },
      (err) => mine === run && fail(err),
    );
  };

  const api = {
    toggle(): void {
      if (phase === "idle") {
        void start();
      } else if (phase === "listening") {
        finish();
      } else {
        // Loading, or still writing: a second click means "never mind".
        leave();
        opts.onState("idle");
      }
    },
    stop(): void {
      if (phase === "idle") return;
      leave();
      opts.onState("idle");
    },
  };
  return api;
}
