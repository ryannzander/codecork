/** What the window and the speech worker say to each other, and the models there are to choose from. */

/** Everything downstream of the microphone works at the rate the speech model was trained on. */
export const RATE = 16000;

export type ModelSize = "tiny" | "base" | "small";
export type Device = "webgpu" | "wasm";

/** Why loading or transcribing failed, so the window can say something useful. */
export type FailureKind = "download" | "memory" | "other";

/**
 * Only ever set by the automated tests: swaps the model for a recogniser that
 * answers with canned text, so everything around the model can be exercised
 * on a machine that cannot download one.
 */
export interface TestSwitch {
  /** How long a pretend transcription takes. */
  delay?: number;
  /** Pretend to download this many bytes, over this many milliseconds, before being ready. */
  download?: { bytes: number; ms: number };
  /** Text to answer with; by default the length of what was heard. */
  text?: string;
  /** Make loading fail in a chosen way, or kill the worker outright. */
  fail?: FailureKind | "crash";
}

export type ToWorker =
  | { type: "load"; model: ModelSize; test?: TestSwitch }
  | { type: "transcribe"; id: number; audio: Float32Array };

export type FromWorker =
  /** Bytes of model files fetched so far. `total` grows while files are still being discovered. */
  | { type: "progress"; loaded: number; total: number }
  | { type: "ready"; model: ModelSize; device: Device | "test" }
  | { type: "failed"; kind: FailureKind; message: string }
  | { type: "result"; id: number; text: string }
  | { type: "error"; id: number; kind: FailureKind; message: string };

export const MODEL_NAME: Record<ModelSize, string> = { tiny: "Tiny", base: "Base", small: "Small" };
