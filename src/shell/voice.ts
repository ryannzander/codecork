/** Dictation. This placeholder is replaced by the local speech-to-text engine. */
export interface DictationOptions {
  onPartial(text: string): void;
  onFinal(text: string): void;
  onState(state: "idle" | "loading" | "listening" | "transcribing" | "error", detail?: string): void;
}

export function createDictation(opts: DictationOptions): { toggle(): void; stop(): void } {
  return {
    toggle: () => opts.onState("error", "Dictation is not available in this build"),
    stop: () => undefined,
  };
}
