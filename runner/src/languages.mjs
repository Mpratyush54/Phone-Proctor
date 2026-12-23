// How each language is built and run inside the sandbox. `entry` is the file the question names
// (solution.py, main.cpp, Main.java, …). Paths are inside the sandbox (/work is the run's directory).

const base = (entry) => entry.replace(/\.[^.]+$/, "");
const javaClass = (entry) => base(entry).split("/").pop();

/** @type {Record<string, { compile?: (entry: string) => string[], run: (entry: string, memoryMb: number) => string[], unlimitedAddressSpace?: boolean, overheadMb?: number, pids?: number }>} */
export const LANGUAGES = {
  // -E -s: no environment or user site (the script directory stays importable for multi-file answers).
  python: { run: (entry) => ["/usr/bin/python3", "-E", "-s", "-B", `/work/${entry}`] },
  javascript: { run: (entry, mem) => ["/usr/bin/node", `--max-old-space-size=${mem}`, "--stack-size=8000", `/work/${entry}`], unlimitedAddressSpace: true, overheadMb: 64 },
  c: { compile: (entry) => ["/usr/bin/gcc", "-O2", "-std=gnu17", "-pipe", "-o", "/work/.bin/main", `/work/${entry}`, "-lm"], run: () => ["/work/.bin/main"] },
  cpp: { compile: (entry) => ["/usr/bin/g++", "-O2", "-std=gnu++17", "-pipe", "-o", "/work/.bin/main", `/work/${entry}`], run: () => ["/work/.bin/main"] },
  java: {
    compile: () => ["/bin/sh", "-c", "find /work -name '*.java' -not -path '/work/.bin/*' > /tmp/sources && /usr/bin/javac -J-Xmx384m -encoding UTF-8 -d /work/.bin @/tmp/sources"],
    run: (entry, mem) => ["/usr/bin/java", `-Xmx${mem}m`, "-Xss64m", "-XX:+UseSerialGC", "-XX:TieredStopAtLevel=1", "-Xshare:auto", "-cp", "/work/.bin", javaClass(entry)],
    unlimitedAddressSpace: true, overheadMb: 192, pids: 64,
  },
};

/** Limits for the compile step: generous, but still sandboxed. */
export const COMPILE_LIMITS = { timeMs: 20_000, memoryMb: 768, pids: 64 };
