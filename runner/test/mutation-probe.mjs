// Mutation probe (not part of the suite): with a deliberately weakened sandbox mounted over src/,
// the attacks the e2e suite checks must succeed; with the real sandbox they must fail.
import { runProgram } from "../src/execute.mjs";

const py = async (code) => (await runProgram({ kind: "program", language: "python", entry: "main.py", files: [{ path: "main.py", content: code }],
  tests: [{ id: "t", stdin: "" }], limits: { timeMs: 3000, memoryMb: 128, outputBytes: 64_000 } })).results[0];
const net = await py("import socket\ntry:\n    socket.create_connection(('1.1.1.1', 53), timeout=2); print('NETWORK OPEN')\nexcept Exception as e:\n    print('network blocked', type(e).__name__)");
console.log("network:", net.status, net.stdout.trim());
const mem = await py("x = bytearray(512 * 1024 * 1024)\nprint('ALLOCATED', len(x))");
console.log("memory:", mem.status, mem.stdout.trim());
const fork = await py("import os\nn = 0\nfor i in range(200):\n    try:\n        if os.fork() == 0:\n            import time; time.sleep(2); os._exit(0)\n        n += 1\n    except OSError:\n        break\nprint('forked', n)");
console.log("processes:", fork.status, fork.stdout.trim());
