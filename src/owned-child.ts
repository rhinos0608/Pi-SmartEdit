import { spawn, type ChildProcess } from "node:child_process";

// Only use with our own detached POSIX groups. Never signal Pi's process group.
export const ownedOptions = { detached: process.platform !== "win32", windowsHide: true };

export function stopOwnedChild(child: ChildProcess): void {
  const pid = child.pid;
  const fallback = () => {
    if (child.exitCode == null && child.signalCode == null) {
      try { child.kill("SIGKILL"); } catch { /* already gone */ }
    }
  };
  if (!pid || pid <= 1) return fallback();
  if (process.platform !== "win32") {
    // A launcher can exit before its children close inherited pipes.
    try { process.kill(-pid, "SIGKILL"); } catch { fallback(); }
    return;
  }
  if (child.exitCode != null || child.signalCode != null) return;
  try {
    const killer = spawn("taskkill.exe", ["/pid", String(pid), "/t", "/f"], {
      stdio: "ignore", windowsHide: true, timeout: 2500, killSignal: "SIGKILL",
    });
    killer.once("error", fallback);
    killer.once("exit", code => { if (code !== 0) fallback(); });
  } catch { fallback(); }
}
