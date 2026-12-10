/**
 * How a Run setting's command line becomes a program and its arguments (never a shell string unless the line
 * itself is one), how that is launched on Windows, and how a running command's ports are found.
 */
import { execFileSync, spawn } from "node:child_process";
import * as fs from "node:fs";
import * as http from "node:http";
import * as net from "node:net";
import * as path from "node:path";
import { describe, expect, it } from "vitest";
import { parseCommand, start, whichWindows, windowsLaunch } from "../../src/core/command";
import { exitedUncollected, httpStatus, listeningPorts, parseExited, parseLsof, parseNetstat, parsePairs, parseProcNet, processTree, treeOf } from "../../src/core/ports";
import { alive, tmp, waitFor, WINDOWS } from "../fixtures/harness";
import { fc } from "../fixtures/prop";

const output = (child: ReturnType<typeof start>): Promise<{ code: number | null; out: string }> =>
  new Promise((resolve, reject) => {
    let out = "";
    child.stdout?.on("data", (d: Buffer) => (out += d.toString()));
    child.stderr?.on("data", (d: Buffer) => (out += d.toString()));
    child.once("error", reject);
    child.once("close", (code) => resolve({ code, out }));
  });

describe("parseCommand", () => {
  it("splits a line into the program and its arguments", () => {
    expect(parseCommand("npm run dev")).toEqual({ argv: ["npm", "run", "dev"], env: {}, shell: false });
    expect(parseCommand("  python3   manage.py\trunserver  ").argv).toEqual(["python3", "manage.py", "runserver"]);
    expect(parseCommand("")).toEqual({ argv: [], env: {}, shell: false });
    expect(parseCommand("   ").argv).toEqual([]);
  });

  it("keeps quoted words whole, with either kind of quote, and empty ones too", () => {
    expect(parseCommand(`node "my server.js" --name 'a b' ""`).argv).toEqual(["node", "my server.js", "--name", "a b", ""]);
    expect(parseCommand(`echo "it's" 'say "hi"' a"b c"d`).argv).toEqual(["echo", "it's", 'say "hi"', "ab cd"]);
    expect(parseCommand(`echo "a \\" b" c\\ d`).argv).toEqual(["echo", 'a " b', "c d"]);
  });

  it("leaves Windows paths alone: a backslash is only an escape before a space, a quote or a dollar sign", () => {
    expect(parseCommand(`C:\\tools\\node.exe .\\scripts\\dev.js`).argv).toEqual(["C:\\tools\\node.exe", ".\\scripts\\dev.js"]);
    expect(parseCommand(`"C:\\Program Files\\nodejs\\node.exe" server.js`).argv).toEqual(["C:\\Program Files\\nodejs\\node.exe", "server.js"]);
    expect(parseCommand(`.venv\\Scripts\\python.exe manage.py`).argv).toEqual([".venv\\Scripts\\python.exe", "manage.py"]);
  });

  it("fills in $PORT and ${NAME}, except inside single quotes, and an unknown name with nothing", () => {
    const vars = { PORT: "4321", HOST: "127.0.0.1" };
    expect(parseCommand("serve --port $PORT -b ${HOST}:$PORT", vars).argv).toEqual(["serve", "--port", "4321", "-b", "127.0.0.1:4321"]);
    expect(parseCommand(`serve "--port=$PORT" '$PORT' \\$PORT`, vars).argv).toEqual(["serve", "--port=4321", "$PORT", "$PORT"]);
    expect(parseCommand("serve $NOPE x", vars).argv).toEqual(["serve", "", "x"]);
    expect(parseCommand("echo 5$ $ $1", { "1": "one" }).argv).toEqual(["echo", "5$", "$", "one"]);
  });

  it("takes NAME=value words in front of the program as environment, not as the program", () => {
    expect(parseCommand("FLASK_DEBUG=1 PORT=$PORT flask run", { PORT: "5000" })).toEqual({ argv: ["flask", "run"], env: { FLASK_DEBUG: "1", PORT: "5000" }, shell: false });
    // The last word is always the program, even when it looks like an assignment.
    expect(parseCommand("A=1 B=2").argv).toEqual(["B=2"]);
    expect(parseCommand("node x=1").argv).toEqual(["node", "x=1"]);
  });

  it("says when a line is a shell script, and never treats quoted operators as one", () => {
    for (const line of ["a && b", "a | b", "a; b", "a > out.txt", "a < in", "a &", "echo `date`", "echo $(date)", 'echo "$(date)"', 'echo "unclosed', "echo 'unclosed"]) expect(parseCommand(line).shell, line).toBe(true);
    for (const line of [`echo "a && b"`, `echo 'a | b; c > d'`, `node -e "1<2"`]) expect(parseCommand(line).shell, line).toBe(false);
    // A backslash in front of an operator is the shell's business too: when in doubt, the shell reads the line.
    expect(parseCommand("echo a\\;b").shell).toBe(true);
  });

  it("splits any line without throwing, and never loses a character it was not told to drop", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 80 }), (line) => {
        const p = parseCommand(line, { PORT: "1" });
        expect(Array.isArray(p.argv)).toBe(true);
        for (const word of p.argv) expect(typeof word).toBe("string");
      }),
      { numRuns: 500 },
    );
    // Plain words come back exactly.
    fc.assert(
      fc.property(fc.array(fc.stringMatching(/^[A-Za-z0-9_./:@%+,-]{1,12}$/), { minLength: 1, maxLength: 8 }), (words) => {
        // A leading NAME=value word would be read as environment: that is the one documented exception.
        fc.pre(!/^[A-Za-z_]\w*=/.test(words[0]!) || words.length === 1);
        expect(parseCommand(words.join(" ")).argv).toEqual(words);
      }),
      { numRuns: 300 },
    );
  });
});

describe("starting a command", () => {
  it("runs the program with the arguments as given: spaces, quotes and shell characters arrive untouched", async () => {
    const dir = tmp("codecork cmd space-");
    const script = path.join(dir, "print args.js");
    fs.writeFileSync(script, "console.log(JSON.stringify(process.argv.slice(2)));\n");
    const nasty = ["a b", `it's "quoted"`, "$HOME && echo pwned", "semi;colon", "100%", "^caret", "back\\slash", "tick`s", "(paren)", "star*", ""];
    const { code, out } = await output(start({ argv: [process.execPath, script, ...nasty], env: {}, shell: false }, "", { cwd: dir, env: process.env }));
    expect(code).toBe(0);
    expect(JSON.parse(out)).toEqual(nasty);
  });

  it("runs in the folder it is given and passes the environment of the line along", async () => {
    const dir = tmp("codecork-cmd-");
    const parsed = parseCommand(`GREETING=hello "${process.execPath}" -e "console.log(process.env.GREETING, process.env.PORT, process.cwd())"`, {});
    const { out } = await output(start(parsed, "", { cwd: dir, env: { ...process.env, PORT: "4000" } }));
    expect(out.trim()).toBe(`hello 4000 ${dir}`);
  });

  it("hands a line with shell syntax to the system's shell, as written", async () => {
    const line = WINDOWS ? "echo one&& echo two" : "echo one && echo two";
    const { out, code } = await output(start(parseCommand(line), line, { cwd: tmp(), env: process.env }));
    expect(code).toBe(0);
    expect(out.replace(/\r/g, "").trim().split("\n").map((l) => l.trim())).toEqual(["one", "two"]);
  });

  it("refuses an empty line, and reports a program that does not exist through the error event", async () => {
    expect(() => start(parseCommand("  "), "  ", { cwd: tmp(), env: process.env })).toThrow("There is no command to run");
    const child = start(parseCommand("codecork-no-such-program-xyz --flag"), "", { cwd: tmp(), env: process.env });
    const result = await new Promise<string>((resolve) => {
      child.once("error", (err: NodeJS.ErrnoException) => resolve(err.code ?? "error"));
      // Windows starts cmd.exe only for .cmd files; a missing program is ENOENT there too.
      child.once("close", (code) => resolve(`exit ${code}`));
    });
    expect(result).toBe("ENOENT");
  });

  it.skipIf(WINDOWS)("puts the command in a process group of its own when asked", async () => {
    const child = start(parseCommand(`"${process.execPath}" -e "setInterval(()=>{},1000)"`), "", { cwd: tmp(), env: process.env, group: true });
    await new Promise((r) => child.once("spawn", r));
    try {
      // Asked of `ps`, which Linux, macOS and the BSDs all have (only Linux has /proc). The group is its own pid.
      const group = execFileSync("ps", ["-o", "pgid=", "-p", String(child.pid)], { encoding: "utf8" });
      expect(Number(group.trim())).toBe(child.pid);
      // And this process is not in it: stopping the group does not stop the app.
      expect(Number(execFileSync("ps", ["-o", "pgid=", "-p", String(process.pid)], { encoding: "utf8" }).trim())).not.toBe(child.pid);
    } finally {
      process.kill(-child.pid!, "SIGKILL");
    }
    await waitFor(() => !alive(child.pid!), "the command to end");
  });
});

describe("launching on Windows", () => {
  const files = new Set(["C:\\nodejs\\node.exe", "C:\\nodejs\\npm.cmd", "C:\\proj\\node_modules\\.bin\\vite.cmd", "C:\\proj\\run.bat", "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\proj\\.venv\\Scripts\\python.exe", "C:\\proj\\gradlew.bat"]);
  // Windows does not tell upper case from lower in file names, and PATHEXT is written in capitals.
  const lower = new Set([...files].map((f) => f.toLowerCase()));
  const exists = (file: string): boolean => lower.has(file.toLowerCase());
  const env = { Path: "C:\\nodejs;C:\\Program Files\\Git\\cmd;C:\\proj\\node_modules\\.bin", PATHEXT: ".com;.exe;.bat;.cmd", ComSpec: "C:\\Windows\\System32\\cmd.exe" };

  it("finds a program the way Windows does: the folder, then PATH, trying each extension", () => {
    expect(whichWindows("node", env, "C:\\proj", exists)).toBe("C:\\nodejs\\node.exe");
    expect(whichWindows("npm", env, "C:\\proj", exists)).toBe("C:\\nodejs\\npm.cmd");
    expect(whichWindows("npm.cmd", env, "C:\\proj", exists)).toBe("C:\\nodejs\\npm.cmd");
    expect(whichWindows("git", env, "C:\\proj", exists)).toBe("C:\\Program Files\\Git\\cmd\\git.exe");
    expect(whichWindows("run", env, "C:\\proj", exists)).toBe("C:\\proj\\run.bat");
    expect(whichWindows(".venv\\Scripts\\python.exe", env, "C:\\proj", exists)).toBe("C:\\proj\\.venv\\Scripts\\python.exe");
    expect(whichWindows(".venv/Scripts/python", env, "C:\\proj", exists)).toBe("C:\\proj\\.venv\\Scripts\\python.exe");
    expect(whichWindows("nope", env, "C:\\proj", exists)).toBeNull();
    // PATH under any spelling of its name.
    expect(whichWindows("node", { PATH: "C:\\nodejs" }, "C:\\proj", exists)).toBe("C:\\nodejs\\node.EXE");
  });

  it("starts an .exe directly, with its arguments as they are", () => {
    expect(windowsLaunch(["node", "my server.js", "--x=a b"], env, "C:\\proj", exists)).toEqual({ file: "C:\\nodejs\\node.exe", args: ["my server.js", "--x=a b"] });
    // Not found: handed to spawn as written, which reports it.
    expect(windowsLaunch(["nope", "a"], env, "C:\\proj", exists)).toEqual({ file: "nope", args: ["a"] });
  });

  it("runs a .cmd or .bat file through cmd.exe, with every argument quoted and escaped", () => {
    const npm = windowsLaunch(["npm", "run", "dev"], env, "C:\\proj", exists);
    expect(npm).toEqual({ file: "C:\\Windows\\System32\\cmd.exe", args: ["/d", "/s", "/c", `"C:\\nodejs\\npm.cmd ^"run^" ^"dev^""`], verbatim: true });
    const nasty = windowsLaunch(["run", "a b", "x&calc", "100%", `say "hi"`, "back\\"], env, "C:\\proj", exists);
    expect(nasty.verbatim).toBe(true);
    const line = nasty.args[3]!;
    // Nothing cmd.exe acts on is left bare: every & | < > % ^ " in an argument has a caret in front of it.
    const inner = line.slice(1, -1).slice("C:\\proj\\run.bat ".length);
    expect(inner).toBe(`^"a^ b^" ^"x^&calc^" ^"100^%^" ^"say^ \\^"hi\\^"^" ^"back\\\\^"`);
    expect(inner.replace(/\^./g, "")).not.toMatch(/[&|<>%"]/);
  });

  it("escapes twice for a shim in node_modules/.bin, which passes its arguments through cmd again", () => {
    const vite = windowsLaunch(["vite", "--port", "5173", "a&b"], env, "C:\\proj", exists);
    expect(vite.args[3]).toBe(`"C:\\proj\\node_modules\\.bin\\vite.cmd ^^^"--port^^^" ^^^"5173^^^" ^^^"a^^^&b^^^""`);
  });

  it("escapes a program path that itself has spaces or brackets", () => {
    const more = new Set([...files, "C:\\my (new) proj\\run.bat"]);
    const out = windowsLaunch(["run", "x"], env, "C:\\my (new) proj", (f) => [...more].some((m) => m.toLowerCase() === f.toLowerCase()));
    expect(out.args[3]).toBe(`"C:\\my^ ^(new^)^ proj\\run.bat ^"x^""`);
  });
});

describe("which ports a command is listening on", () => {
  it("builds the tree of a process from parent pairs, and survives a loop in them", () => {
    const pairs: [number, number][] = [[2, 1], [3, 2], [4, 2], [5, 4], [9, 8], [8, 9]];
    expect(treeOf(pairs, 2).sort()).toEqual([2, 3, 4, 5]);
    expect(treeOf(pairs, 5)).toEqual([5]);
    expect(treeOf(pairs, 8).sort()).toEqual([8, 9]);
    expect(treeOf([], 7)).toEqual([7]);
  });

  it("reads what ps and PowerShell print", () => {
    expect(parsePairs("    1     0\n  812     1\r\n 4001   812\n\nPID PPID\n x y\n")).toEqual([[1, 0], [812, 1], [4001, 812]]);
  });

  it("reads Linux's table of sockets, keeping only the listening ones", () => {
    const text = [
      "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
      "   0: 0100007F:1F90 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55501 1 0000000000000000 100 0 0 10 0",
      "   1: 0100007F:C350 0100007F:1F90 01 00000000:00000000 00:00000000 00000000  1000        0 55502 1 0000000000000000 20 4 30 10 -1",
      "   2: 00000000000000000000000000000000:0BB8 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1000        0 55503 1 0000000000000000 100 0 0 10 0",
      "garbage",
    ].join("\n");
    expect(parseProcNet(text)).toEqual([["55501", 8080], ["55503", 3000]]);
    expect(parseProcNet("")).toEqual([]);
  });

  it("reads what lsof prints on macOS", () => {
    expect(parseLsof("p4001\nf22\nn*:3000\nf23\nn127.0.0.1:5173\nn[::1]:5173\np4002\nnlocalhost:http\n").sort()).toEqual([3000, 5173]);
  });

  it("reads from ps which processes have exited and only wait to be collected", () => {
    // macOS prints the state with its flags after it; Linux much the same.
    expect(parseExited("  501 S\n  502 Z\n 7001 Z+\n  503 Ss\n  504 R+\n\n")).toEqual([502, 7001]);
    expect(parseExited("")).toEqual([]);
    expect(parseExited("PID STAT\nZ 12\n")).toEqual([]);
  });

  it.skipIf(WINDOWS)("asks the system about such a process: one that ended while its parent never looked", async () => {
    // The shell starts a child and then becomes `sleep`, which will never collect it. The child ends a second
    // later: one that ended before the shell had changed into `sleep` could still be collected by the shell.
    const parent = spawn("sh", ["-c", "sleep 1 & echo $!; exec sleep 30"], { stdio: ["ignore", "pipe", "ignore"] });
    try {
      let out = "";
      parent.stdout.on("data", (d: Buffer) => (out += d.toString()));
      const pid = Number(await waitFor(() => (/^\d+\n/.test(out) ? out.trim() : ""), "the child's number"));
      // A signal still "reaches" it, which is why it has to be asked about.
      await waitFor(async () => (await exitedUncollected([pid, parent.pid!, process.pid])).includes(pid), "the child to be reported as exited");
      expect(await exitedUncollected([pid, parent.pid!, process.pid])).toEqual([pid]);
      expect(() => process.kill(pid, 0)).not.toThrow();
      expect(await exitedUncollected([])).toEqual([]);
    } finally {
      parent.kill("SIGKILL");
    }
  });

  it("reads what netstat prints on Windows", () => {
    const text = "\r\nActive Connections\r\n\r\n  Proto  Local Address          Foreign Address        State           PID\r\n  TCP    0.0.0.0:135            0.0.0.0:0              LISTENING       1048\r\n  TCP    127.0.0.1:5173         0.0.0.0:0              LISTENING       9120\r\n  TCP    127.0.0.1:50001        127.0.0.1:5173         ESTABLISHED     7788\r\n  TCP    [::1]:5173             [::]:0                 LISTENING       9120\r\n";
    expect(parseNetstat(text)).toEqual([[1048, 135], [9120, 5173], [9120, 5173]]);
  });

  it("finds the port a real grandchild process opens, and nothing of anyone else's", async () => {
    // A parent that starts a child, which is the one that listens: what `npm run dev` looks like from outside.
    const dir = tmp("codecork-ports-");
    const server = path.join(dir, "server.js");
    fs.writeFileSync(server, `require("http").createServer((q, s) => s.end("ok")).listen(0, "127.0.0.1", function () { require("fs").writeFileSync(${JSON.stringify(path.join(dir, "port"))}, String(this.address().port)); });\n`);
    const parent = start({ argv: [process.execPath, "-e", `require("child_process").spawn(process.execPath, [${JSON.stringify(server)}], { stdio: "inherit" }); setInterval(() => {}, 1000);`], env: {}, shell: false }, "", { cwd: dir, env: process.env, group: true });
    const mine = net.createServer().listen(0, "127.0.0.1");
    try {
      const port = Number(await waitFor(() => (fs.existsSync(path.join(dir, "port")) ? fs.readFileSync(path.join(dir, "port"), "utf8") : ""), "the grandchild to listen"));
      const tree = await processTree(parent.pid!);
      expect(tree[0]).toBe(parent.pid);
      expect(tree.length).toBeGreaterThanOrEqual(2);
      const ports = await waitFor(async () => {
        const found = await listeningPorts(await processTree(parent.pid!));
        return found.length ? found : undefined;
      }, "the port to show up");
      expect(ports).toEqual([port]);
      expect(ports).not.toContain((mine.address() as net.AddressInfo).port);
      expect(await httpStatus(port)).toBe(200);
    } finally {
      mine.close();
      if (WINDOWS) parent.kill();
      else process.kill(-parent.pid!, "SIGKILL");
    }
  });

  it("tells a web server from something that merely has a port open", async () => {
    const raw = net.createServer((s) => s.end("not http\r\n")).listen(0, "127.0.0.1");
    const web = http.createServer((_q, s) => s.writeHead(404).end()).listen(0, "127.0.0.1");
    await new Promise((r) => setTimeout(r, 50));
    expect(await httpStatus((raw.address() as net.AddressInfo).port, 500)).toBeNull();
    expect(await httpStatus((web.address() as net.AddressInfo).port, 500)).toBe(404);
    raw.close();
    web.close();
    expect(await listeningPorts([])).toEqual([]);
  });
});
