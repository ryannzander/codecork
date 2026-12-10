/**
 * A pretend cloud for the fake CLI: sessions that "run" on their own between one CLI call and the next.
 *
 * Nothing runs in the background. A session is a script of steps with waits, written to a file when it is
 * created; what has happened by now is worked out from the script, the clock, and what was sent to it since
 * (messages, answers, a stop). Every CLI process that looks at a session works out the same story, so a
 * list, a stream and a second stream opened later all agree, and a stream that is opened late replays what
 * it missed.
 *
 * FAKE_CLOUD_HOME=<dir> turns it on. Without it the fake CLI answers like Claude Code 2.1.341, which lists
 * no cloud sessions and refuses to stream one.
 *
 * Steps (in a task or message as `FAKE:steps [...]`, or one of the named ones below):
 *   {wait: ms}                       time passes
 *   {say: text}                      the agent writes a paragraph
 *   {stream: text}                   the same, typed out word by word for whoever is watching live
 *   {use: name, input, result, error, takes}   a tool call and what it returned `takes` ms later
 *   {todo: [[text, status], ...]}    the agent's checklist
 *   {ask: name, input}               a permission question; the turn waits for yes or no
 *   {question: text, options: []}    a question in words; the turn waits for the answer
 *   {push: branch}                   `git push` of that branch, as the agent would run it
 *   {pr: url}                        the agent says it opened this pull request
 *   {end: true} / {fail: message}    the turn finishes, well or badly
 * Named: FAKE:quick  FAKE:long  FAKE:question  FAKE:permission  FAKE:crash  FAKE:pr  FAKE:idle
 * (FAKE:slow and FAKE:fail are taken: they are about creating the session, see fake-claude.)
 */
const fs = require("node:fs");
const path = require("node:path");

const home = process.env.FAKE_CLOUD_HOME || "";
const enabled = () => !!home;
/** The session's task as it reads in the thread: without the markers that only steer this fake. */
const shown = (text) => String(text).replace(/FAKE:steps\s+\[[\s\S]*\]/, "").replace(/FAKE:\w+/g, "").replace(/\s+/g, " ").trim();
const file = (id) => path.join(home, "sessions", `${id}.json`);
const inputsFile = (id) => path.join(home, "sessions", `${id}.inputs.jsonl`);

const NAMED = {
  quick: [{ wait: 60 }, { say: "On it." }, { use: "Bash", input: { command: "npm test" }, result: "12 passed", takes: 60 }, { wait: 40 }, { say: "All done: the tests pass." }, { end: true }],
  long: [{ wait: 150 }, { stream: "Looking at the project first." }, { use: "Read", input: { file_path: "/home/user/demo/README.md" }, result: "# demo" }, { wait: 400 }, { use: "Bash", input: { command: "npm test" }, result: "12 passed", takes: 300 }, { wait: 400 }, { stream: "Halfway there." }, { wait: 600 }, { say: "Finished the slow task." }, { end: true }],
  question: [{ wait: 60 }, { say: "Before I start, one thing." }, { question: "Which database should I use?", options: ["Postgres", "SQLite"] }, { wait: 60 }, { say: "Thanks, going with {answer}." }, { end: true }],
  permission: [{ wait: 60 }, { ask: "Bash", input: { command: "rm -rf build" } }, { wait: 60 }, { say: "Cleaned up ({verdict})." }, { end: true }],
  crash: [{ wait: 60 }, { say: "Trying." }, { wait: 60 }, { fail: "The container ran out of disk space." }],
  pr: [{ wait: 60 }, { say: "Making the change." }, { use: "Edit", input: { file_path: "/home/user/demo/README.md" }, result: "ok" }, { push: "claude/add-login-x1" }, { pr: "https://github.com/acme/demo/pull/7" }, { end: true }],
  idle: [{ wait: 30 }, { say: "Nothing to do." }, { end: true }],
};

/** The steps a task or a follow-up message stands for. */
function stepsFor(text, followUp) {
  const custom = /FAKE:steps\s+(\[[\s\S]*\])/.exec(text);
  if (custom) {
    try {
      return JSON.parse(custom[1]);
    } catch {
      return [{ fail: "FAKE:steps did not parse" }];
    }
  }
  const named = [...text.matchAll(/FAKE:(\w+)/g)].map((m) => m[1]).find((n) => NAMED[n]);
  if (named) return NAMED[named];
  return followUp ? [{ wait: 80 }, { say: `Got it: ${text.replace(/FAKE:\w+/g, "").trim()}` }, { end: true }] : NAMED.quick;
}

function create(session) {
  fs.mkdirSync(path.dirname(file(session.id)), { recursive: true });
  fs.writeFileSync(file(session.id), JSON.stringify({ createdAt: Date.now(), ...session }));
}

function load(id) {
  try {
    return JSON.parse(fs.readFileSync(file(id), "utf8"));
  } catch {
    return undefined;
  }
}

function all() {
  try {
    return fs
      .readdirSync(path.join(home, "sessions"))
      .filter((f) => f.endsWith(".json"))
      .map((f) => load(f.slice(0, -5)))
      .filter(Boolean);
  } catch {
    return [];
  }
}

/** Something sent to a session: {kind: "message", text} | {kind: "answer", request, response} | {kind: "stop"}. */
function input(id, entry) {
  fs.appendFileSync(inputsFile(id), `${JSON.stringify({ at: Date.now(), ...entry })}\n`);
}

function inputs(id) {
  try {
    return fs.readFileSync(inputsFile(id), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  } catch {
    return [];
  }
}

/**
 * Everything that has happened in a session by `now`: the stream-json messages in order, each with the time
 * it happened, and how the session stands. Messages marked `live` are only for a stream that was open then.
 */
function story(session, now) {
  // The clock is read by the caller before the inputs are, so nothing sent after `now` can change what was told.
  const sent = inputs(session.id).filter((i) => i.at <= now);
  const events = [];
  let status = "idle";
  let branch;
  let pr;
  let t = session.createdAt;
  let last = t;
  const emit = (msg, opts = {}) => {
    events.push({ t, live: !!opts.live, msg: { ...msg, uuid: `${session.id}:${events.length}`, session_id: session.id } });
    last = t;
  };
  const assistant = (content) => emit({ type: "assistant", message: { role: "assistant", content } });
  const stops = sent.filter((i) => i.kind === "stop");
  const answers = sent.filter((i) => i.kind === "answer");
  const turns = [{ at: session.createdAt, text: session.prompt ?? "", steps: session.steps ?? stepsFor(session.prompt ?? "", false) }, ...sent.filter((i) => i.kind === "message").map((m) => ({ at: m.at, text: m.text, uuid: m.uuid, steps: stepsFor(m.text, true) }))];
  let tool = 0;
  let asks = 0;

  for (const turn of turns) {
    t = Math.max(t, turn.at);
    if (t > now) break;
    const started = t;
    if (turn.text) emit({ type: "user", message: { role: "user", content: [{ type: "text", text: turn.text }] } });
    status = "busy";
    let answer = "";
    let verdict = "";
    /** A stop that arrived while this turn was running and before the moment `until`. */
    const stopped = (until) => stops.find((s) => !s.used && s.at >= started && s.at <= until);
    const interrupt = (s) => {
      s.used = true;
      t = s.at;
      emit({ type: "result", subtype: "interrupted", is_error: false, result: "" });
      status = "idle";
    };
    let over = false;
    for (const step of turn.steps) {
      const fill = (text) => String(text).replace(/\{answer\}/g, answer).replace(/\{verdict\}/g, verdict);
      if (step.wait !== undefined) {
        t += step.wait;
        const s = stopped(Math.min(t, now));
        if (s) {
          interrupt(s);
          over = true;
          break;
        }
        if (t > now) return { events, status, updatedAt: last, branch, pr };
        continue;
      }
      if (step.say !== undefined) assistant([{ type: "text", text: fill(step.say) }]);
      else if (step.stream !== undefined) {
        const text = fill(step.stream);
        for (const part of text.match(/\S+\s*/g) ?? []) emit({ type: "stream_event", event: { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: part } } }, { live: true });
        assistant([{ type: "text", text }]);
      } else if (step.todo !== undefined) assistant([{ type: "tool_use", id: `${session.id}-t${++tool}`, name: "TodoWrite", input: { todos: step.todo.map(([content, state]) => ({ content, status: state })) } }]);
      else if (step.use !== undefined || step.push !== undefined) {
        const id = `${session.id}-t${++tool}`;
        const name = step.push !== undefined ? "Bash" : step.use;
        const toolInput = step.push !== undefined ? { command: `git push -u origin ${step.push}` } : (step.input ?? {});
        const result = step.push !== undefined ? ` * [new branch]      ${step.push} -> ${step.push}\nbranch '${step.push}' set up to track 'origin/${step.push}'.` : (step.result ?? "ok");
        assistant([{ type: "tool_use", id, name, input: toolInput }]);
        t += step.takes ?? 0;
        const s = stopped(Math.min(t, now));
        if (s) {
          interrupt(s);
          over = true;
          break;
        }
        if (t > now) return { events, status, updatedAt: last, branch, pr };
        emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: result, ...(step.error ? { is_error: true } : {}) }] } });
        if (step.push !== undefined) branch = step.push;
      } else if (step.pr !== undefined) {
        pr = step.pr;
        assistant([{ type: "text", text: `I opened a pull request: ${step.pr}` }]);
      } else if (step.ask !== undefined || step.question !== undefined) {
        const request = `${session.id}-q${++asks}`;
        const id = `${session.id}-t${++tool}`;
        const isQuestion = step.question !== undefined;
        const toolInput = isQuestion ? { questions: [{ question: step.question, header: "Choice", options: (step.options ?? []).map((label) => ({ label, description: "" })), multiSelect: false }] } : (step.input ?? {});
        const name = isQuestion ? "AskUserQuestion" : step.ask;
        assistant([{ type: "tool_use", id, name, input: toolInput }]);
        emit({ type: "control_request", request_id: request, request: { subtype: "can_use_tool", tool_name: name, input: toolInput, tool_use_id: id } });
        const got = answers.find((a) => a.request === request);
        if (!got) {
          const s = stopped(now);
          if (s) {
            interrupt(s);
            over = true;
            break;
          }
          return { events, status: "waiting", updatedAt: last, branch, pr };
        }
        t = Math.max(t, got.at);
        const allowed = got.response?.behavior === "allow";
        verdict = allowed ? "allowed" : "denied";
        answer = Object.values(got.response?.updatedInput?.answers ?? {})[0] ?? "";
        emit({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: allowed ? (isQuestion ? `The user answered: ${answer}` : "done") : (got.response?.message ?? "denied"), ...(allowed ? {} : { is_error: true }) }] } });
      } else if (step.fail !== undefined) {
        emit({ type: "result", subtype: "error_during_execution", is_error: true, result: step.fail });
        status = "failed";
        over = true;
        break;
      } else if (step.end !== undefined) {
        emit({ type: "result", subtype: "success", is_error: false, result: "" });
        status = "idle";
        over = true;
        break;
      }
    }
    if (!over) {
      emit({ type: "result", subtype: "success", is_error: false, result: "" });
      status = "idle";
    }
  }
  return { events, status, updatedAt: last, branch, pr };
}

module.exports = { enabled, create, load, all, input, story, stepsFor, shown };
