/**
 * Keeps one booted, unused Claude process per kind so a task never waits for
 * the CLI to start. Each process serves exactly one task: a fresh context
 * keeps the quick path's prompt small, and tasks in flight never share state.
 * The system prompt is identical across processes, so it stays prompt-cached.
 */
import { ClaudeProcess, type ClaudeOptions } from "./process";

export type Kind = "quick" | "full" | "chat";

export interface Spare {
  proc: ClaudeProcess;
  /** Per-process data from the factory, e.g. the MCP session the process is wired to. */
  tag: string;
}

export type Factory = (kind: Kind) => { options: ClaudeOptions; tag: string };

/** Quick tweaks arrive in bursts ("fire and forget"), so two are kept booted. */
const DEPTH: Record<Kind, number> = { quick: 2, full: 1, chat: 1 };

export class ClaudePool {
  private readonly spares = new Map<Kind, Spare[]>();
  private readonly live = new Set<ClaudeProcess>();
  private disposed = false;

  constructor(
    private readonly factory: Factory,
    private readonly log: (line: string) => void = () => undefined,
    /** Called with each process as it is started. */
    private readonly started: (kind: Kind, proc: ClaudeProcess) => void = () => undefined,
  ) {}

  /** A booted process of this kind that nobody has taken yet, left where it is. */
  peek(kind: Kind): ClaudeProcess | undefined {
    return (this.spares.get(kind) ?? []).find((s) => !s.proc.exited)?.proc;
  }

  /** Boots spares ahead of need. Safe to call often. */
  warm(kinds: Kind[] = ["quick", "full", "chat"]): void {
    if (this.disposed) return;
    for (const kind of kinds) {
      const list = (this.spares.get(kind) ?? []).filter((s) => !s.proc.exited);
      while (list.length < DEPTH[kind]) list.push(this.spawn(kind));
      this.spares.set(kind, list);
    }
  }

  /** Hands over a booted process and starts booting its replacement. */
  take(kind: Kind): Spare {
    const list = (this.spares.get(kind) ?? []).filter((s) => !s.proc.exited);
    // Oldest first: it has had the longest to boot.
    const spare = list.shift() ?? this.spawn(kind);
    this.spares.set(kind, list);
    this.warm([kind]);
    return spare;
  }

  /** Drops the spares so the next ones pick up changed settings. */
  refresh(): void {
    for (const list of this.spares.values()) for (const spare of list) spare.proc.kill();
    this.spares.clear();
  }

  /** Stops every process. The promise resolves once they have all ended. */
  dispose(): Promise<void> {
    this.disposed = true;
    const stopped = [...this.live];
    for (const proc of stopped) proc.kill();
    this.spares.clear();
    return Promise.all(stopped.map((proc) => proc.ended)).then(() => undefined);
  }

  private spawn(kind: Kind): Spare {
    const { options, tag } = this.factory(kind);
    const proc = new ClaudeProcess(options);
    this.live.add(proc);
    proc.ready.then(
      () => this.log(`claude #${proc.id} (${kind}, ${options.model}) ready in ${Date.now() - proc.startedAt} ms`),
      (err: Error) => this.log(`claude #${proc.id} (${kind}) failed to start: ${err.message}`),
    );
    proc.on("exit", () => {
      this.live.delete(proc);
      const list = this.spares.get(kind);
      if (list) this.spares.set(kind, list.filter((s) => s.proc !== proc));
    });
    this.started(kind, proc);
    return { proc, tag };
  }
}
