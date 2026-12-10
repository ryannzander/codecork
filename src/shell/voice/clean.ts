/**
 * Tidies what the speech model wrote before it goes into the message box.
 *
 * The model was trained on subtitles, and it shows: silence comes back as
 * "[BLANK_AUDIO]" or as the sign-off of a video ("Thank you.", "Thanks for
 * watching!"). Those are removed; real words are left alone.
 */

/** Sound descriptions the model writes in brackets or parentheses. */
const NOISE_WORDS =
  /\b(blank|silence|silent|music|applause|laugh\w*|noise|inaudible|sound\w*|sigh\w*|cough\w*|breath\w*|static|beep\w*|click\w*|typing|keyboard|wind|footsteps|chuckl\w*|clears throat|background|no audio|no speech|pause|ambient|buzz\w*|hum\w*|ringing|speaking in foreign language)\b/i;

/** Never something a person dictates to a coding tool: it is what the model says when it hears nothing. */
const ALWAYS_PHANTOM = [
  /^thanks? (you )?(so much )?for (watching|listening|viewing)\b.*$/i,
  /^(please )?(like and )?subscribe\b.*$/i,
  /^(subtitles|captions|transcri\w+) (by|provided by)\b.*$/i,
  /^www\.\S+$/i,
  /^i'?ll see you (guys )?(in the )?next (time|video|one)\b.*$/i,
  /^see you (in the )?next (time|video)\b.*$/i,
];

/** Plausible on their own, but also what the model makes of a breath or a knock. Dropped only when there was barely any sound. */
const PHANTOM_WHEN_FAINT = /^(thank you|thanks|you|bye|bye[- ]bye|okay|ok|so|oh|uh|um|hmm|mm|yeah|i|the|and|a)$/i;

export interface Heard {
  /** How much of the audio was louder than the room, if known. */
  voicedMs?: number;
}

/** A real "okay" or "thank you" has more voice in it than this. */
const FAINT_MS = 320;

export function cleanTranscript(raw: string, heard: Heard = {}): string {
  let text = raw
    // Stage directions: [BLANK_AUDIO], [ Silence ], (upbeat music), *sighs*.
    .replace(/\[[^\]]*\]/g, " ")
    .replace(/\(([^)]*)\)/g, (all, inner: string) => (NOISE_WORDS.test(inner) ? " " : all))
    .replace(/\*([^*]*)\*/g, (all, inner: string) => (NOISE_WORDS.test(inner) ? " " : all))
    // Music notes and the ">>" that marks a change of speaker in subtitles.
    .replace(/[♪♫]+/g, " ")
    .replace(/(^|\s)>>+/g, " ")
    .replace(/\s+/g, " ")
    .replace(/ ([,.;:!?])/g, "$1")
    .trim();

  // A sentence made only of punctuation is what is left of a removed stage direction.
  if (!/[\p{L}\p{N}]/u.test(text)) return "";

  const bare = text.replace(/[.!?,…\s]+$/g, "").trim();
  if (ALWAYS_PHANTOM.some((re) => re.test(bare))) return "";
  if (heard.voicedMs !== undefined && heard.voicedMs < FAINT_MS && PHANTOM_WHEN_FAINT.test(bare)) return "";

  // The same short phrase over and over is the model stuck in a loop on noise.
  const stuck = /^(.{1,40}?)(?:[\s,.!?]+\1){3,}[\s,.!?]*$/i.exec(text);
  if (stuck) text = stuck[1]!.trim();

  return capitalise(text);
}

/** Abbreviations whose full stop does not end a sentence. */
const NOT_AN_END = /(?:^|[\s(])(?:e\.g|i\.e|etc|vs|approx|fig|mr|mrs|ms|dr)\.$/i;

/** Upper-cases the start of each sentence, unless the word carries its own capitals (iPhone, eBay). */
function capitalise(text: string): string {
  return text.replace(/(^|[.!?]["')]?\s+)(["'(]?)(\p{Ll})(\p{L}*)/gu, (all, lead: string, quote: string, first: string, rest: string, at: number) => {
    if (/\p{Lu}/u.test(rest)) return all;
    if (lead && NOT_AN_END.test(text.slice(Math.max(0, at - 8), at + 1))) return all;
    return lead + quote + first.toUpperCase() + rest;
  });
}
