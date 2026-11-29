// The isolation of every run: an nsjail command line built from the run's limits. Pure (unit-tested
// in test/sandbox.test.mjs, where each isolation setting is checked and mutation-tested).
//
// Each run gets:
//   - new user, mount, PID, IPC, UTS, cgroup and NETWORK namespaces (no network at all: the new
//     network namespace has only a down loopback; nsjail is never given --disable_clone_newnet);
//   - an empty root with read-only bind mounts of the toolchains, a private /tmp tmpfs and the run's
//     own work directory (itself on a per-run tmpfs in the runner) as the only writable places;
//   - an unprivileged uid/gid (65534, nobody) and no capabilities;
//   - cgroup v2 limits on memory (no swap), pids and CPU, and rlimits on CPU time, file size and open files;
//   - a wall-clock limit (nsjail --time_limit) on top of the runner's own timer;
//   - a seccomp-bpf policy refusing the system calls a program never needs (ptrace, mount, kernel
//     keyrings, bpf, perf, namespaces, module loading, …) and every socket family except AF_UNIX.

export const NOBODY = 65534;

/** Read-only mounts every run sees: the toolchains and their libraries, nothing else of the host. */
export const READ_ONLY_MOUNTS = ["/usr", "/lib", "/lib64", "/bin", "/etc/alternatives", "/etc/java-17-openjdk", "/etc/ssl/certs", "/etc/localtime"];

/** System calls refused with EPERM (kafel policy for nsjail --seccomp_string). */
export const DENIED_SYSCALLS = ["ptrace", "process_vm_readv", "process_vm_writev", "mount", "pivot_root", "chroot", "swapon", "swapoff",
  "reboot", "kexec_load", "init_module", "finit_module", "delete_module", "add_key", "request_key", "keyctl", "bpf",
  "perf_event_open", "unshare", "setns", "userfaultfd", "acct", "quotactl", "syslog", "personality", "iopl", "ioperm", "open_by_handle_at",
  "name_to_handle_at", "fanotify_init", "lookup_dcookie", "vhangup", "settimeofday", "clock_settime", "clock_adjtime", "adjtimex", "sethostname", "setdomainname"];

/** Socket families other than AF_UNIX (1) are refused with EAFNOSUPPORT (97). */
export function seccompPolicy() {
  return [
    `ERRNO(1) { ${DENIED_SYSCALLS.join(", ")} }`,
    "ERRNO(97) { socket(domain, type, protocol) { domain != 1 } }",
    "DEFAULT ALLOW",
  ].join("\n");
}

/**
 * nsjail arguments for one sandboxed command.
 * @param {{ workDir: string, cmd: string[], timeMs: number, memoryMb: number, pids?: number, fileMb?: number,
 *   tmpMb?: number, cpuMsPerSec?: number, env?: Record<string,string>, extraRw?: string[], unlimitedAddressSpace?: boolean,
 *   nsjail?: string }} spec
 */
export function nsjailArgs(spec) {
  const seconds = Math.max(1, Math.ceil(spec.timeMs / 1000));
  const memBytes = spec.memoryMb * 1024 * 1024;
  const args = [
    "--mode", "o",
    "--quiet",
    "--hostname", "sandbox",
    // inside:outside:count: the jailed process is nobody inside AND outside the user namespace (never root on the host).
    "--user", `${NOBODY}:${NOBODY}:1`, "--group", `${NOBODY}:${NOBODY}:1`,
    "--cwd", "/work",
    // Wall-clock limit (the runner also kills at timeMs + grace) and CPU-time limit.
    "--time_limit", String(seconds + 1),
    "--rlimit_cpu", String(seconds + 1),
    // Address space: languages with large reservations (JVM, V8) are bounded by the cgroup instead.
    "--rlimit_as", spec.unlimitedAddressSpace ? "inf" : String(spec.memoryMb + 64),
    "--rlimit_fsize", String(spec.fileMb ?? 16),
    "--rlimit_nofile", "64",
    "--rlimit_stack", "64",
    "--rlimit_core", "0",
    // cgroup v2: memory without swap, process count, one CPU.
    "--use_cgroupv2",
    "--cgroup_mem_max", String(memBytes),
    "--cgroup_mem_swap_max", "0",
    "--cgroup_pids_max", String(spec.pids ?? 32),
    "--cgroup_cpu_ms_per_sec", String(spec.cpuMsPerSec ?? 1000),
    "--seccomp_string", seccompPolicy(),
  ];
  for (const dir of spec.readOnly ?? READ_ONLY_MOUNTS) args.push("--bindmount_ro", dir);
  args.push("--bindmount_ro", "/dev/null", "--bindmount_ro", "/dev/urandom", "--bindmount_ro", "/dev/zero");
  args.push("--bindmount", `${spec.workDir}:/work`);
  for (const rw of spec.extraRw ?? []) args.push("--bindmount", rw);
  args.push("--mount", `none:/tmp:tmpfs:size=${(spec.tmpMb ?? 16) * 1024 * 1024}`);
  const env = { PATH: "/usr/local/bin:/usr/bin:/bin", HOME: "/tmp", LANG: "C.UTF-8", ...(spec.env ?? {}) };
  for (const [k, v] of Object.entries(env)) args.push("--env", `${k}=${v}`);
  args.push("--", ...spec.cmd);
  return args;
}

/** Settings a run must never lose (checked at start-up and in tests). */
export function assertIsolation(args) {
  const text = args.join(" ");
  const problems = [];
  if (args.includes("--disable_clone_newnet") || args.includes("-N")) problems.push("network namespace disabled");
  for (const flag of ["--disable_clone_newuser", "--disable_clone_newns", "--disable_clone_newpid", "--disable_clone_newipc", "--disable_clone_newcgroup", "--keep_caps", "--keep_env", "--disable_proc_rw_never", "--proc_rw"]) {
    if (args.includes(flag)) problems.push(`${flag} present`);
  }
  for (const flag of ["--cgroup_mem_max", "--cgroup_pids_max", "--time_limit", "--rlimit_cpu", "--rlimit_fsize", "--seccomp_string", "--user"]) {
    if (!args.includes(flag)) problems.push(`${flag} missing`);
  }
  const user = String(args[args.indexOf("--user") + 1]).split(":"), group = String(args[args.indexOf("--group") + 1]).split(":");
  if (user.includes("0") || group.includes("0") || user.length !== 3 || group.length !== 3) problems.push("runs as root inside or outside the user namespace");
  if (/--bindmount \/:|--bindmount_ro \/ |--chroot \//.test(text)) problems.push("host root exposed");
  if (problems.length) throw new Error("sandbox isolation incomplete: " + problems.join(", "));
  return true;
}
