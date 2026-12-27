// @vitest-environment node
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
  cappedArgv,
  KILL_SCRIPT,
  newProcessId,
  parseStatus,
  SPAWN_SCRIPT,
  STATUS_SCRIPT,
} from "./internal.js";

// The scripts rely on setsid and /proc, so they only run on Linux.
const isLinux =
  process.platform === "linux" &&
  spawnSync("sh", ["-c", "command -v setsid"]).status === 0;

test.skipIf(!isLinux)(
  "spawn, status and kill scripts work under a real bash",
  async () => {
    const home = mkdtempSync(join(tmpdir(), "tenki-cvx-"));
    const procHome = execFileSync("sh", [
      "-c",
      'getent passwd "$(id -u)" | cut -d: -f6',
    ])
      .toString()
      .trim();
    const run = (script: string, env: Record<string, string>) =>
      execFileSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH, HOME: home, ...env },
      }).toString();
    const status = (id: string) =>
      parseStatus(
        run(STATUS_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_TAIL: "1000" }),
        1000,
      );
    const settle = () => new Promise((r) => setTimeout(r, 300));

    const quick = newProcessId();
    run(SPAWN_SCRIPT, {
      TENKI_CVX_ID: quick,
      TENKI_CVX_CMD: 'echo "$HOME" && exit 7',
    });
    await settle();
    expect(status(quick)).toEqual({
      state: "exited",
      exitCode: 7,
      output: `${home}\n`,
      outputTruncated: false,
    });

    const server = newProcessId();
    run(SPAWN_SCRIPT, {
      TENKI_CVX_ID: server,
      TENKI_CVX_CMD: "echo started; sleep 30",
    });
    await settle();
    expect(status(server)).toMatchObject({
      state: "running",
      output: "started\n",
    });
    expect(
      run(KILL_SCRIPT, {
        TENKI_CVX_ID: server,
        TENKI_CVX_SIGNAL: "TERM",
      }).trim(),
    ).toBe("signaled");
    await settle();
    expect(status(server)).toMatchObject({ state: "killed", signal: "TERM" });

    expect(status(newProcessId())).toMatchObject({ state: "missing" });

    // A HOME override in the caller's env must not move the process directory.
    const moved = newProcessId();
    run(SPAWN_SCRIPT, {
      TENKI_CVX_ID: moved,
      TENKI_CVX_CMD: "sleep 30",
      HOME: "/nonexistent",
    });
    await settle();
    expect(status(moved)).toMatchObject({ state: "running" });

    // A pid whose start time no longer matches belongs to someone else now.
    writeFileSync(join(procHome, ".tenki-convex/proc", moved, "start"), "1\n");
    expect(status(moved)).toMatchObject({ state: "lost" });
    expect(
      run(KILL_SCRIPT, {
        TENKI_CVX_ID: moved,
        TENKI_CVX_SIGNAL: "TERM",
      }).trim(),
    ).toBe("gone");
    execFileSync("bash", [
      "-c",
      `kill -- -$(cat "${join(procHome, ".tenki-convex/proc", moved, "pid")}")`,
    ]);

    // Children the command leaves behind keep it running, and kill reaches them.
    const daemon = newProcessId();
    run(SPAWN_SCRIPT, {
      TENKI_CVX_ID: daemon,
      TENKI_CVX_CMD: "sleep 30 & exit 0",
    });
    await settle();
    expect(status(daemon)).toMatchObject({ state: "running" });
    expect(
      run(KILL_SCRIPT, {
        TENKI_CVX_ID: daemon,
        TENKI_CVX_SIGNAL: "TERM",
      }).trim(),
    ).toBe("signaled");
    await settle();
    expect(status(daemon)).toMatchObject({ state: "exited", exitCode: 0 });

    // INT and HUP reach the process where env can restore their handlers.
    const canReset =
      spawnSync("env", ["--default-signal=INT", "true"]).status === 0;
    for (const signal of canReset ? ["INT", "HUP"] : []) {
      const id = newProcessId();
      run(SPAWN_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_CMD: "sleep 30" });
      await settle();
      expect(
        run(KILL_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_SIGNAL: signal }).trim(),
      ).toBe("signaled");
      await settle();
      expect(status(id)).toMatchObject({ state: "killed", signal });
    }
  },
);

test.skipIf(!isLinux)(
  "a record from before a restart never counts, even when its pid leads another spawn's group",
  async () => {
    const procHome = execFileSync("sh", [
      "-c",
      'getent passwd "$(id -u)" | cut -d: -f6',
    ])
      .toString()
      .trim();
    const run = (script: string, env: Record<string, string>) =>
      execFileSync("bash", ["-c", script], {
        env: { PATH: process.env.PATH, ...env },
      }).toString();
    const status = (id: string) =>
      parseStatus(
        run(STATUS_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_TAIL: "100" }),
        100,
      );
    const marker = `tenki-cvx-daemon-${process.pid}`;
    const other = newProcessId();
    run(SPAWN_SCRIPT, {
      TENKI_CVX_ID: other,
      TENKI_CVX_CMD: `exec -a ${marker} sleep 30 & exit 0`,
    });
    await new Promise((r) => setTimeout(r, 500));
    const pid = readFileSync(
      join(procHome, ".tenki-convex/proc", other, "pid"),
      "utf8",
    );
    // A record written before a restart, whose pid now leads the other spawn's group.
    const stale = newProcessId();
    const dir = join(procHome, ".tenki-convex/proc", stale);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "pid"), pid);
    writeFileSync(join(dir, "start"), "1\n");
    writeFileSync(join(dir, "boot"), "00000000-0000-0000-0000-000000000000\n");
    writeFileSync(join(dir, "log"), "");
    try {
      expect(status(stale)).toMatchObject({ state: "lost" });
      expect(
        run(KILL_SCRIPT, {
          TENKI_CVX_ID: stale,
          TENKI_CVX_SIGNAL: "TERM",
        }).trim(),
      ).toBe("gone");
      expect(status(other)).toMatchObject({ state: "running" });
    } finally {
      spawnSync("pkill", ["-f", marker]);
    }
  },
);

test.skipIf(!isLinux)(
  "only the user's own regular token file counts, and nothing spawns or runs without one",
  async () => {
    // A private stand-in for /dev/shm, so planting files there leaves the host's alone.
    const shm = mkdtempSync(join(tmpdir(), "tenki-cvx-shm-"));
    const run = (script: string, env: Record<string, string>) => {
      expect(script).toContain("/dev/shm/");
      // The timeout fails the test if a planted FIFO blocks the script.
      return execFileSync(
        "bash",
        ["-c", script.replaceAll("/dev/shm/", `${shm}/`)],
        {
          env: { PATH: process.env.PATH, ...env },
          stdio: "pipe",
          timeout: 5_000,
        },
      ).toString();
    };
    const status = (id: string) =>
      parseStatus(
        run(STATUS_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_TAIL: "100" }),
        100,
      );
    const marker = `tenki-cvx-token-${process.pid}`;
    const spawned: string[] = [];
    const spawnOne = () => {
      const id = newProcessId();
      spawned.push(id);
      run(SPAWN_SCRIPT, {
        TENKI_CVX_ID: id,
        TENKI_CVX_CMD: `exec -a ${marker} sleep 30`,
      });
      return id;
    };
    const procHome = execFileSync("sh", [
      "-c",
      'getent passwd "$(id -u)" | cut -d: -f6',
    ])
      .toString()
      .trim();
    const uid = execFileSync("id", ["-u"]).toString().trim();
    const token = join(shm, `.tenki-convex-boot.${uid}`);
    try {
      const id = spawnOne();
      await new Promise((r) => setTimeout(r, 300));
      expect(status(id)).toMatchObject({ state: "running" });

      // A symlink in the token's place is ignored, even one that reads the right token.
      const decoy = join(shm, "decoy");
      renameSync(token, decoy);
      symlinkSync(decoy, token);
      expect(status(id)).toMatchObject({ state: "lost" });

      // So is a FIFO, which would block a read.
      rmSync(token);
      execFileSync("mkfifo", [token]);
      expect(status(id)).toMatchObject({ state: "lost" });
      expect(
        run(KILL_SCRIPT, { TENKI_CVX_ID: id, TENKI_CVX_SIGNAL: "TERM" }).trim(),
      ).toBe("gone");
      expect(spawnOne).toThrow(/no boot token/);

      // A record with an empty boot never matches a missing token.
      writeFileSync(join(procHome, ".tenki-convex/proc", id, "boot"), "");
      expect(status(id)).toMatchObject({ state: "lost" });
    } finally {
      spawnSync("pkill", ["-f", marker]);
      rmSync(shm, { recursive: true, force: true });
      for (const id of spawned) {
        rmSync(join(procHome, ".tenki-convex/proc", id), {
          recursive: true,
          force: true,
        });
      }
    }
  },
);

test("exec output is capped per stream inside the sandbox, keeping the exit code", () => {
  const [bash, ...args] = cappedArgv(
    ["bash", "-c", "head -c 100000 /dev/zero; echo oops >&2; exit 3"],
    5,
  );
  const r = spawnSync(bash, args);
  expect(r.status).toBe(3);
  expect(r.stdout.byteLength).toBe(5);
  expect(r.stderr.toString()).toBe("oops\n");
  const argv = spawnSync(
    bash,
    cappedArgv(["printf", "%s", "a b"], 100).slice(1),
  );
  expect(argv.stdout.toString()).toBe("a b");
});

test("a command that writes past the cap itself keeps its own exit code", () => {
  const [bash, ...args] = cappedArgv(["head", "-c", "100000", "/dev/zero"], 5);
  const r = spawnSync(bash, args);
  expect(r.status).toBe(0);
  expect(r.stdout.byteLength).toBe(5);
});

test("argv runs a program, never the wrapper's shell builtins", () => {
  for (const argv of [["cap"], ["shopt"]]) {
    const [bash, ...args] = cappedArgv(argv, 100);
    expect(spawnSync(bash, args).status).toBe(127);
  }
});

// The guest agent sends TERM to every process of a timed-out run; older agents
// signal only the process they started.
test.each([
  { signalled: "every process of the run", target: (pid: number) => -pid },
  { signalled: "only the started process", target: (pid: number) => pid },
])(
  "signalling $signalled ends the command and keeps its output",
  async ({ target }) => {
    const marker = `tenki-cvx-test-${process.pid}`;
    const [bash, ...args] = cappedArgv(
      ["bash", "-c", `echo hi; echo oops >&2; exec -a ${marker} sleep 30`],
      1 << 20,
    );
    // detached gives the run its own process group, so -pid reaches all of it.
    const child = spawn(bash, args, { detached: true });
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => (out += b));
    child.stderr.on("data", (b) => (err += b));
    const closed = new Promise((r) => child.on("close", r));
    await new Promise((r) => setTimeout(r, 500));
    process.kill(target(child.pid!), "SIGTERM");
    const ended = await Promise.race([
      closed.then(() => true),
      new Promise((r) => setTimeout(() => r(false), 5000)),
    ]);
    const left = spawnSync("pgrep", ["-f", marker]).stdout.toString().trim();
    if (left) spawnSync("pkill", ["-f", marker]);
    expect({ ended, out, err, signal: child.signalCode, left }).toEqual({
      ended: true,
      out: "hi\n",
      err: "oops\n",
      signal: "SIGTERM",
      left: "",
    });
  },
  10_000,
);

test("an exit file caught mid-write reads as still running", () => {
  expect(parseStatus("exited  12\nout", 100)).toMatchObject({
    state: "running",
    output: "out",
  });
  expect(parseStatus("exited 0 3\nok\n", 100)).toMatchObject({
    state: "exited",
    exitCode: 0,
  });
});
