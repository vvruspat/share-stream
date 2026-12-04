import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";

export interface MusicRoute {
  account: string;
  code: string;
  host: string;
  port: number;
}
const blockBytes = (1 + 2 * 480) * Float32Array.BYTES_PER_ELEMENT;

export class MusicReceiver {
  readonly id = randomUUID();
  private readonly child;
  private queue: Uint8Array[] = [];
  private remainder = Buffer.alloc(0);
  private waiting?: (value: Uint8Array | null) => void;
  private closed = false;

  constructor(
    binary: string,
    readonly route: MusicRoute,
    readonly sender?: string,
    bufferMs = 40,
  ) {
    this.child = spawn(binary, ["--listen"], { stdio: ["pipe", "pipe", "ignore"] });
    this.child.stdout.on("data", (data: Buffer) => {
      if (this.closed) return;
      const bytes = this.remainder.length ? Buffer.concat([this.remainder, data]) : data;
      let offset = 0;
      while (offset + blockBytes <= bytes.length) {
        const block = new Uint8Array(bytes.subarray(offset, offset + blockBytes));
        offset += blockBytes;
        if (this.waiting) {
          this.waiting(block);
          this.waiting = undefined;
        } else {
          this.queue.push(block);
          // A suspended renderer must resume at the live edge.
          if (this.queue.length > 4) this.queue.shift();
        }
      }
      this.remainder = Buffer.from(bytes.subarray(offset));
    });
    this.child.once("error", () => this.stop());
    this.child.once("close", () => this.stop());
    this.child.stdin.on("error", () => this.stop());
    this.child.stdin.end(
      JSON.stringify({
        code: route.code,
        host: route.host,
        port: route.port,
        bufferMs,
        sender: sender ?? "0".repeat(32),
      }) + "\n",
    );
  }

  matches(route?: MusicRoute) {
    return (
      route?.account === this.route.account &&
      route.code === this.route.code &&
      route.host === this.route.host &&
      route.port === this.route.port
    );
  }

  read(): Promise<Uint8Array | null> {
    if (this.closed) return Promise.resolve(null);
    if (this.waiting) return Promise.reject(new Error("A music read is already pending."));
    const next = this.queue.shift();
    if (next) return Promise.resolve(next);
    return new Promise((resolve) => {
      this.waiting = resolve;
    });
  }

  stop() {
    if (this.closed) return;
    this.closed = true;
    this.queue = [];
    this.waiting?.(null);
    this.waiting = undefined;
    this.child.kill();
  }
}
