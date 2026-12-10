/**
 * The speech-to-text engine. It lives in a worker so that listening never
 * freezes the window, and everything happens on this computer: the audio is
 * never sent anywhere. The only network traffic is the one-time download of
 * the model itself, which the browser then keeps.
 */
import { RATE, type Device, type FailureKind, type FromWorker, type ModelSize, type TestSwitch, type ToWorker } from "./voice/protocol";

const scope = self as unknown as {
  postMessage(message: FromWorker): void;
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  location: Location;
};

type Recogniser = (audio: Float32Array) => Promise<string>;

/** English-only models: smaller and more accurate than the multilingual ones of the same size. */
const REPOS: Record<ModelSize, string[]> = {
  tiny: ["onnx-community/whisper-tiny.en", "Xenova/whisper-tiny.en"],
  base: ["onnx-community/whisper-base.en", "Xenova/whisper-base.en"],
  small: ["onnx-community/whisper-small.en", "Xenova/whisper-small.en"],
};

/** How fast people talk at the very most, in tokens: a cap that stops the model from rambling on noise. */
const TOKENS_PER_SECOND = 10;

class Failure extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
  ) {
    super(message);
  }
}

function text(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === "string" ? err : String(err);
}

function classify(err: unknown, loading: boolean): FailureKind {
  if (err instanceof Failure) return err.kind;
  // The runtime reports a failed allocation as a bare number (the address of the exception) or as an abort.
  if (typeof err === "number") return "memory";
  const message = text(err);
  if (/out of memory|bad_alloc|allocation failed|failed to allocate|memory access out of bounds|invalid array (buffer )?length|aborted\(|\boom\b|device (is |was )?lost/i.test(message)) return "memory";
  if (loading && (!navigator.onLine || /fetch|network|load file|locate file|unauthorized|forbidden|gateway|unavailable|timeout|\(\d{3}\)/i.test(message))) return "download";
  return "other";
}

/** A real graphics card, not the software stand-in that is slower than plain WebAssembly. */
async function graphicsCard(): Promise<boolean> {
  try {
    const gpu = (navigator as unknown as { gpu?: { requestAdapter(o?: object): Promise<{ isFallbackAdapter?: boolean; info?: { isFallbackAdapter?: boolean } } | null> } }).gpu;
    const adapter = await gpu?.requestAdapter({ powerPreference: "high-performance" });
    return !!adapter && !adapter.isFallbackAdapter && !adapter.info?.isFallbackAdapter;
  } catch {
    return false;
  }
}

async function loadModel(size: ModelSize): Promise<{ run: Recogniser; device: Device }> {
  const { pipeline, env, LogLevel } = await import("@huggingface/transformers");
  env.allowLocalModels = false;
  // The runtime's notes about which operator runs where are of no use to anyone reading the app's console.
  env.logLevel = LogLevel.ERROR;
  // The runtime ships with the app, so it is read from there and not from a public CDN.
  env.useWasmCache = false;
  const wasm = env.backends.onnx.wasm;
  if (wasm) {
    const dir = new URL("./ort/", scope.location.href).href;
    wasm.wasmPaths = { mjs: `${dir}ort-wasm-simd-threaded.asyncify.mjs`, wasm: `${dir}ort-wasm-simd-threaded.asyncify.wasm` };
    // Threads need shared memory, which a page only gets when the app turns it on.
    if (typeof SharedArrayBuffer === "undefined") wasm.numThreads = 1;
  }

  // Several files load at once; the bar shows all of them together and never moves backwards.
  const files = new Map<string, { loaded: number; total: number }>();
  let reported = 0;
  const progress = (info: { status: string; file?: string; loaded?: number; total?: number }): void => {
    if (info.status !== "progress" || !info.file || !info.total) return;
    files.set(info.file, { loaded: info.loaded ?? 0, total: info.total });
    let loaded = 0;
    let total = 0;
    for (const f of files.values()) {
      loaded += f.loaded;
      total += f.total;
    }
    const now = Date.now();
    if (now - reported < 100 && loaded < total) return;
    reported = now;
    scope.postMessage({ type: "progress", loaded, total });
  };

  // On a graphics card the model runs at full precision with a compact decoder; in WebAssembly
  // it runs the 8-bit version, which is a third of the size and fast on a processor.
  const attempts: { device: Device; dtype: string | Record<string, string> }[] = [];
  if (await graphicsCard()) attempts.push({ device: "webgpu", dtype: { encoder_model: "fp32", decoder_model_merged: "q4" } });
  attempts.push({ device: "wasm", dtype: "q8" });

  let last: unknown = new Error("No speech model could be loaded");
  for (const attempt of attempts) {
    for (const repo of REPOS[size]) {
      try {
        files.clear();
        const asr = await pipeline("automatic-speech-recognition", repo, {
          device: attempt.device,
          dtype: attempt.dtype as never,
          progress_callback: progress as never,
        });
        const run: Recogniser = async (audio) => {
          const seconds = audio.length / RATE;
          const out = await asr(audio, { max_new_tokens: Math.min(224, 24 + Math.ceil(seconds * TOKENS_PER_SECOND)) } as never);
          const first = Array.isArray(out) ? out[0] : out;
          return (first as { text?: string } | undefined)?.text ?? "";
        };
        // The first run on a graphics card compiles its programs; do that now, not on the first words.
        if (attempt.device === "webgpu") await run(new Float32Array(RATE));
        return { run, device: attempt.device };
      } catch (err) {
        last = err;
        // This repository lacks that variant of the files: the other one may have it.
        if (/locate file/i.test(text(err))) continue;
        // Offline is offline for every variant; trying the others would only repeat the wait.
        if (classify(err, true) === "download") throw new Failure("download", text(err));
        // Anything else is this device not coping; the next one may.
        break;
      }
    }
  }
  throw last;
}

/** Stands in for the model in the automated tests. */
function testRecogniser(test: TestSwitch): Recogniser {
  return async (audio) => {
    await new Promise((r) => setTimeout(r, test.delay ?? 50));
    return test.text ?? ` heard ${(audio.length / RATE).toFixed(1)} seconds`;
  };
}

let recognise: Recogniser | null = null;
/** One thing at a time: a transcription asked for while the model loads waits for it. */
let chain: Promise<void> = Promise.resolve();

async function load(model: ModelSize, test?: TestSwitch): Promise<void> {
  try {
    if (test) {
      if (test.fail === "crash") {
        // Outside any promise, so it reaches the window the way a real crash does.
        setTimeout(() => {
          throw new Error("test crash");
        });
        return;
      }
      const steps = test.download ? 20 : 0;
      for (let i = 1; i <= steps; i++) {
        await new Promise((r) => setTimeout(r, test.download!.ms / steps));
        scope.postMessage({ type: "progress", loaded: (test.download!.bytes * i) / steps, total: test.download!.bytes });
      }
      if (test.fail) throw new Failure(test.fail, `test ${test.fail}`);
      recognise = testRecogniser(test);
      scope.postMessage({ type: "ready", model, device: "test" });
      return;
    }
    const loaded = await loadModel(model);
    recognise = loaded.run;
    scope.postMessage({ type: "ready", model, device: loaded.device });
  } catch (err) {
    scope.postMessage({ type: "failed", kind: classify(err, true), message: text(err) });
  }
}

async function transcribe(id: number, audio: Float32Array): Promise<void> {
  try {
    if (!recognise) throw new Error("The speech model is not loaded");
    scope.postMessage({ type: "result", id, text: await recognise(audio) });
  } catch (err) {
    scope.postMessage({ type: "error", id, kind: classify(err, false), message: text(err) });
  }
}

scope.onmessage = (e) => {
  const message = e.data;
  chain = chain.then(() => (message.type === "load" ? load(message.model, message.test) : transcribe(message.id, message.audio)));
};
