/**
 * Which shell commands deserve a second look. In "auto" mode everything else
 * runs without asking; these still stop for a yes.
 */

/** `git`, then any of its own options (`-C dir`, `-c k=v`, `--no-pager`), then the subcommand. */
const GIT = String.raw`\bgit\b(?:\s+(?:-[cC]\s+\S+|--?[\w-]+(?:=\S+)?))*\s+`;

const RISKY: { test: RegExp; why: string }[] = [
  { test: /(^|[\s;&|(`])(sudo|doas|pkexec)\b/, why: "runs as administrator" },
  // A recursive or forced delete, with the flag anywhere among the arguments and in its long form too.
  { test: /\brm\b(?=[^;&|\n]*?\s(?:-[a-zA-Z]*[rRf][a-zA-Z]*|--(?:recursive|force|no-preserve-root))(?:[\s;&|)]|$))/, why: "deletes files" },
  { test: /\bfind\b[^;&|\n]*\s-(delete|exec|execdir|ok|okdir)\b/, why: "deletes files" },
  { test: /\b(rmdir|shred|mkfs\w*|fdisk|diskutil)\b/, why: "deletes or reformats" },
  { test: /\bdd\s+[^|;]*\bof=/, why: "writes to a device" },
  { test: new RegExp(`${GIT}push\\b`), why: "publishes commits" },
  { test: new RegExp(`${GIT}(reset\\s+--hard|clean\\b|checkout\\s+(--\\s|\\.([\\s;&|)]|$))|restore\\b|rebase\\b|branch\\s+-D)`), why: "discards local work" },
  { test: /\b(npm|pnpm|yarn|bun)\s+publish\b/, why: "publishes a package" },
  { test: /\b(curl|wget)\b[^|;]*\|\s*(sudo\s+)?((ba|z|fi|da|k)?sh|python[23]?|node|perl|ruby)\b/, why: "runs a downloaded script" },
  { test: /\b(shutdown|reboot|halt|poweroff|killall|pkill)\b/, why: "stops other programs" },
  { test: /\bchmod\s+(-R\s+)?[0-7]*7[0-7]{2}\b|\bchown\s+-R\b/, why: "changes permissions" },
  { test: /(^|[\s;&|(])(\/|~)([\s;&|)]|$)|[\s=<>"'(](\/(etc|usr|bin|sbin|var|System|Library)|~\/\.(ssh|aws|config))\b/, why: "touches files outside the project" },
  { test: /\b(vercel|netlify|firebase|fly|railway|wrangler|gh\s+release|gh\s+pr\s+(create|merge))\b/, why: "deploys or publishes" },
  { test: /\b(next|npm\s+run|pnpm|yarn|bun\s+run)\s+build\b/, why: "a production build breaks the running preview" },
];

/** Why a command is risky, or null when it is not. */
export function risk(command: string): string | null {
  if (typeof command !== "string") return null;
  for (const r of RISKY) if (r.test.test(command)) return r.why;
  return null;
}

/** Programs whose first argument says what they do: a rule for them names that too (`npm install`, `node build.js`). */
const MULTI = new Set(["npm", "pnpm", "yarn", "bun", "npx", "git", "gh", "node", "python", "python3", "pip", "pip3", "cargo", "go", "docker", "make", "deno", "sh", "bash", "zsh", "perl", "ruby", "php"]);

/** Programs that only run another program: a rule for one would allow anything at all. */
const WRAPPERS = new Set(["sudo", "doas", "pkexec", "su", "env", "xargs", "eval", "exec", "command", "builtin", "nohup", "time", "nice", "timeout", "watch", "ssh", "source", "."]);

/**
 * The prefix an "always allow" rule would cover: `npm install`, `git status`, `ls`.
 * Null for anything chained or redirected, where a prefix says too little, and
 * for commands no prefix describes: `git -C x …`, `node -e …`, `env …`.
 */
export function ruleFor(command: string): string | null {
  const text = typeof command === "string" ? command.trim() : "";
  if (!text || /[;&|`$<>\n\r]/.test(text)) return null;
  const words = text.split(/\s+/);
  const first = words[0]!;
  if (!/^[\w./-]+$/.test(first)) return null;
  const program = first.split("/").pop()!;
  if (WRAPPERS.has(program)) return null;
  if (!MULTI.has(program)) return first;
  const second = words[1];
  if (second === undefined) return first;
  // An option first (`git -C dir push`, `python -c code`) hides what will run: no rule covers that.
  return /^[\w@.:/-]+$/.test(second) && !second.startsWith("-") ? `${first} ${second}` : null;
}

/**
 * True when the rule `command` would be saved under is one of the saved ones:
 * a rule allows the commands it could have been made from and no others.
 * Chained, redirected and risky commands never are.
 */
export function allowedBy(rules: string[], command: string): boolean {
  if (!Array.isArray(rules)) return false;
  const rule = ruleFor(command);
  if (!rule || risk(command)) return false;
  return rules.includes(rule);
}
