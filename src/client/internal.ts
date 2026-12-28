import type { Infer } from "convex/values";
import type { phaseValidator, remoteValidator } from "../component/schema.js";

export type Phase = Infer<typeof phaseValidator>;
export type RemoteSummary = Infer<typeof remoteValidator>;

/** The subset of a `@tenkicloud/sandbox` Session this package relies on. */
export interface SessionLike {
  id: string;
  state: string;
  timeoutAt?: Date;
  cpuCores: number;
  memoryMb: number;
  diskSizeGb: number;
  sticky: boolean;
}

export const TAG_PREFIX = "cvx:";
// Tenki tags are capped at 32 chars of [a-z0-9_:.-], so identities are hashed.
const TAG_HASH_CHARS = 32 - TAG_PREFIX.length;

export async function adoptionTag(
  namespace: string,
  ownerId: string,
  key: string,
): Promise<string> {
  const bytes = new TextEncoder().encode(`${namespace}\n${ownerId}\n${key}`);
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
  const hex = Array.from(digest, (b) => b.toString(16).padStart(2, "0")).join(
    "",
  );
  return TAG_PREFIX + hex.slice(0, TAG_HASH_CHARS);
}

export function phaseFromState(state: string): Phase {
  switch (state) {
    case "RUNNING":
      return "ready";
    case "PAUSING":
      return "pausing";
    case "PAUSED":
      return "paused";
    case "RESUMING":
      return "resuming";
    // The SDK treats a guest-initiated shutdown as stopped but resumable.
    case "USER_SHUTDOWN":
      return "paused";
    case "TERMINATING":
    case "TERMINATED":
      return "terminated";
    default:
      return "provisioning";
  }
}

/** Listing returns TERMINATING sessions; they must never be adopted. */
export function isLive(session: { state: string }): boolean {
  return phaseFromState(session.state) !== "terminated";
}

export function summarize(session: SessionLike): RemoteSummary {
  const timeoutAt = session.timeoutAt?.getTime();
  return {
    state: session.state,
    ...(timeoutAt && Number.isFinite(timeoutAt) && timeoutAt > 0
      ? { timeoutAt }
      : {}),
    cpuCores: session.cpuCores,
    memoryMb: session.memoryMb,
    diskSizeGb: session.diskSizeGb,
    sticky: session.sticky,
  };
}

/** UUIDv7 session ids sort by creation time; the oldest live session wins a race. */
export function canonical<T extends { id: string }>(
  sessions: T[],
): T | undefined {
  return sessions.reduce<T | undefined>(
    (min, s) => (!min || s.id < min.id ? s : min),
    undefined,
  );
}

export function truncateUtf8(
  bytes: Uint8Array,
  maxBytes: number,
): { text: string; truncated: boolean } {
  const truncated = bytes.byteLength > maxBytes;
  return {
    text: new TextDecoder().decode(
      truncated ? bytes.subarray(0, maxBytes) : bytes,
    ),
    truncated,
  };
}

export function toArgv(command: string | string[]): string[] {
  if (typeof command === "string") return ["bash", "-lc", command];
  if (command.length === 0) throw new Error("command must not be empty");
  return command;
}

// The SDK buffers a command's whole output in the action's memory, so the cap is
// applied in the guest: each stream keeps its first $1 bytes and drains the rest.
// The command then replaces the shell, so its exit status and signal are the ones
// the guest agent reports. On a timeout the agent sends TERM to every process of
// the run; head holds its output until it exits, so the caps ignore TERM and end
// when the command closes its output.
export const EXEC_SCRIPT = `max=$1
shift
exec > >(trap "" TERM; head -c "$max"; cat > /dev/null) 2> >(trap "" TERM; head -c "$max" >&2; cat > /dev/null)
exec "$@"`;

/** Runs `argv` with each output stream capped at `maxBytes` inside the sandbox. */
export function cappedArgv(argv: string[], maxBytes: number): string[] {
  return ["bash", "-c", EXEC_SCRIPT, "bash", String(maxBytes), ...argv];
}

const ERROR_CODES: Record<string, string> = {
  MissingAuthTokenError: "unauthenticated",
  InvalidAuthTokenError: "unauthenticated",
  UnauthorizedError: "unauthenticated",
  PermissionDeniedError: "permission_denied",
  QuotaExceededError: "quota_exceeded",
  CapacityUnavailableError: "capacity_unavailable",
  RateLimitedError: "rate_limited",
  InvalidResourceConfigError: "invalid_argument",
  SessionNotFoundError: "not_found",
  SessionTerminatedError: "terminated",
  SessionExpiredError: "terminated",
  InvalidStateError: "invalid_state",
  FileNotFoundError: "file_not_found",
  SnapshotFailedError: "snapshot_failed",
  SnapshotWaitTimeoutError: "snapshot_failed",
  ResumeFailedError: "resume_failed",
  PauseFailedError: "pause_failed",
  WaitReadyFailedError: "not_ready",
  TemplateRuntimeFailedError: "runtime_failed",
  PortLimitExceededError: "port_limit_exceeded",
  InboundDisabledError: "inbound_disabled",
  SnapshotNotFoundError: "snapshot_not_found",
  TemplateNotFoundError: "invalid_argument",
  RegistryImageNotFoundError: "invalid_argument",
  InvalidTemplateSpecError: "invalid_argument",
  DataPlaneNotReadyError: "unavailable",
  CommandTimeoutError: "timeout",
};

// Codes the SDK leaves as a generic SandboxError, read from its "[code] message" text.
const RPC_CODES: Record<string, string> = {
  invalid_argument: "invalid_argument",
  unavailable: "unavailable",
  deadline_exceeded: "timeout",
};
const RPC_CODE = /^\[([a-z_]+)\]/;
// The SDK's readiness waits throw plain Errors.
const TERMINAL = /session entered terminal state/;
const WAIT_TIMEOUT = /timeout waiting for session/;

// Tenki reports an empty balance as a generic failed_precondition.
const NO_CREDITS = /balance is empty|top up/i;

export function describeError(err: unknown): { code: string; message: string } {
  if (err instanceof Error) {
    if (err.name === "InvalidStateError" && NO_CREDITS.test(err.message)) {
      return { code: "insufficient_credits", message: err.message };
    }
    const code =
      ERROR_CODES[err.name] ??
      (TERMINAL.test(err.message)
        ? "terminated"
        : WAIT_TIMEOUT.test(err.message)
          ? "timeout"
          : RPC_CODES[RPC_CODE.exec(err.message)?.[1] ?? ""]);
    return { code: code ?? "internal", message: err.message };
  }
  return { code: "internal", message: String(err) };
}

export function isGone(err: unknown): boolean {
  const code = describeError(err).code;
  return code === "not_found" || code === "terminated";
}

// Background processes outlive the exec that starts them. Their state lives under
// the user's passwd home (a caller's HOME override can't move it), not /tmp, which
// the SDK documents as cleared across a pause. Inputs arrive via env, never
// interpolated. A pid only counts as ours if its start time matches the one
// recorded at spawn, so a pid reused after a restart is never reported or signaled.
// Once that pid exits, anything it left in its process group (setsid made the pid
// the group id, which Linux won't reuse while the group has members) still counts.
// Nothing counts across a restart: a per-user boot token on tmpfs (kept by pause/resume,
// unlike the kernel boot_id that restores regenerate) must match the one recorded at
// spawn. Only a regular file the user owns counts, so another user's FIFO or symlink
// can't hang or spoof it; without a token nothing counts and spawn refuses.
const PRELUDE = `home=$(getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6)
D="\${home:-$HOME}/.tenki-convex/proc/$TENKI_CVX_ID"
start_of() { sed -n 's/^.*) \\([^Z]\\)/\\1/p' "/proc/$1/stat" 2>/dev/null | cut -d' ' -f20; }
boot_id() {
  f=/dev/shm/.tenki-convex-boot.$(id -u)
  if [ ! -e "$f" ] && t=$(mktemp /dev/shm/.tenki-convex-tmp.XXXXXX 2>/dev/null); then
    cat /proc/sys/kernel/random/uuid > "$t" 2>/dev/null && ln "$t" "$f" 2>/dev/null
    rm -f "$t"
  fi
  [ -f "$f" ] && [ ! -L "$f" ] && [ -O "$f" ] && cat "$f" 2>/dev/null
}
alive() {
  p=$(cat "$D/pid" 2>/dev/null) || return 1
  b=$(boot_id)
  [ -n "$b" ] && [ "$(cat "$D/boot" 2>/dev/null)" = "$b" ] || return 1
  s=$(start_of "$p")
  if [ -n "$s" ]; then [ "$s" = "$(cat "$D/start" 2>/dev/null)" ]; return; fi
  for f in /proc/[0-9]*/stat; do
    { read -r l < "$f"; } 2>/dev/null || continue
    r=\${l##*) }
    set -- $r
    [ "$1" != Z ] && [ "$3" = "$p" ] && return 0
  done
  return 1
}`;

// Background jobs of a non-interactive shell ignore INT and QUIT, and nohup
// ignores HUP. Where env can restore them (GNU coreutils 8.31+), the process
// starts with default handlers so every signal kill allows reaches it.
export const SPAWN_SCRIPT = `set -e
${PRELUDE}
b=$(boot_id) || b=
[ -n "$b" ] || { echo "no boot token in /dev/shm, so the process could not be tracked" >&2; exit 1; }
mkdir -p "$D"
export TENKI_CVX_DIR="$D"
reset=nohup
env --default-signal=HUP true 2>/dev/null && reset="env --default-signal=HUP,INT,QUIT"
setsid $reset bash -c 'cmd=$TENKI_CVX_CMD; dir=$TENKI_CVX_DIR; unset TENKI_CVX_CMD TENKI_CVX_DIR TENKI_CVX_ID; bash -lc "$cmd"; echo $? > "$dir/exit.tmp"; mv "$dir/exit.tmp" "$dir/exit"' > "$D/log" 2>&1 < /dev/null &
pid=$!
echo "$pid" > "$D/pid"
start_of "$pid" > "$D/start" || true
echo "$b" > "$D/boot"
echo "$pid"`;

export const STATUS_SCRIPT = `${PRELUDE}
[ -d "$D" ] || { echo missing; exit 0; }
size=$(wc -c < "$D/log" | tr -d ' ')
if alive; then echo "running - $size"
elif [ -f "$D/exit" ]; then echo "exited $(cat "$D/exit") $size"
elif [ -f "$D/signal" ]; then echo "killed $(cat "$D/signal") $size"
else echo "lost - $size"; fi
tail -c "$TENKI_CVX_TAIL" "$D/log"`;

export const KILL_SCRIPT = `${PRELUDE}
[ -f "$D/pid" ] || { echo missing; exit 0; }
if alive && kill -s "$TENKI_CVX_SIGNAL" -- "-$(cat "$D/pid")" 2>/dev/null; then
  echo "$TENKI_CVX_SIGNAL" > "$D/signal"; echo signaled
else echo gone; fi`;

/** `lost`: ended without recording an exit, e.g. the sandbox restarted. */
export type ProcessState = "running" | "exited" | "killed" | "lost" | "missing";

export function parseStatus(stdout: string, tailBytes: number) {
  const newline = stdout.indexOf("\n");
  const head = newline === -1 ? stdout : stdout.slice(0, newline);
  const [state, exit, size] = head.trim().split(" ");
  if (state === "missing")
    return { state: "missing" as const, output: "", outputTruncated: false };
  const output = newline === -1 ? "" : stdout.slice(newline + 1);
  if (state === "exited" && !/^\d+$/.test(exit ?? "")) {
    return {
      state: "running" as const,
      output,
      outputTruncated: Number(size) > tailBytes,
    };
  }
  return {
    state: state as ProcessState,
    ...(state === "exited" ? { exitCode: Number(exit) } : {}),
    ...(state === "killed" ? { signal: exit } : {}),
    output,
    outputTruncated: Number(size) > tailBytes,
  };
}

const PROCESS_ID = /^[a-z0-9]{8,32}$/;

export function requireProcessId(processId: string) {
  if (!PROCESS_ID.test(processId))
    throw new Error(`invalid processId "${processId}"`);
}

export function newProcessId(): string {
  return crypto.randomUUID().replaceAll("-", "").slice(0, 16);
}
