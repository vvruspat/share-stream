import {
  closeSync,
  ftruncateSync,
  futimesSync,
  mkdirSync,
  openSync,
  renameSync,
  writeSync,
} from "node:fs";
import { dirname } from "node:path";
import { randomUUID } from "node:crypto";

// The plug-in can keep reading account preferences after Chat quits. This separate
// process lease distinguishes a live desktop from a previously selected room.
export function announceDesktop(accountFile: string): () => void {
  mkdirSync(dirname(accountFile), { recursive: true, mode: 0o700 });
  const target = accountFile + ".desktop";
  const temporary = target + "." + randomUUID();
  const file = openSync(temporary, "wx", 0o600);
  try {
    writeSync(file, String(process.pid));
    renameSync(temporary, target);
  } catch (error) {
    closeSync(file);
    throw error;
  }
  const timer = setInterval(() => {
    const now = new Date();
    futimesSync(file, now, now);
  }, 1000);
  return () => {
    clearInterval(timer);
    try {
      ftruncateSync(file, 0);
    } finally {
      closeSync(file);
    }
  };
}
