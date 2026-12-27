/**
 * Runs one runtime process and stops it when the daemon goes away (SPEC §5.6 watchdog).
 *
 * The daemon starts this script with an IPC channel instead of starting the runtime itself. The
 * kernel closes the channel however the daemon ends, SIGKILL included, so `disconnect` is both
 * how the daemon asks for a stop and how its death is noticed.
 *
 * `node watchdog.ts <grace ms> <command> [args...]`
 */
import { spawn } from "node:child_process"

const [grace, command = "", ...args] = process.argv.slice(2)
const child = spawn(command, args, { stdio: ["ignore", "inherit", "inherit"] })

let stopping = false
const stop = () => {
  if (stopping) return
  stopping = true
  child.kill("SIGTERM")
  setTimeout(() => child.kill("SIGKILL"), Number(grace))
}

child.on("error", () => process.exit(127))
child.on("exit", (code) => process.exit(code ?? 1))
process.on("disconnect", stop)
for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"] as const) process.on(signal, stop)

// The daemon may already be gone: then there was no `disconnect` to hear.
if (process.connected) process.send?.({ pid: child.pid }, () => {})
else stop()
