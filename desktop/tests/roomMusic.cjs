// Exercise the packaged audio path with a real UDP relay and a stereo test sender.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { randomBytes } = require("node:crypto");
const { join } = require("node:path");

module.exports = async function testRoomMusic(main, root, build, expect) {
  const relay = spawn(
    "python3",
    [
      "-u",
      "-c",
      [
        "import asyncio",
        "from relay import Relay",
        "async def serve():",
        "    transport, _ = await asyncio.get_running_loop().create_datagram_endpoint(Relay, local_addr=('127.0.0.1', 0))",
        "    print(transport.get_extra_info('sockname')[1], flush=True)",
        "    await asyncio.Event().wait()",
        "asyncio.run(serve())",
      ].join("\n"),
    ],
    { cwd: join(root, "server"), stdio: ["ignore", "pipe", "inherit"] },
  );
  let sender;
  try {
    const port = Number((await once(createInterface({ input: relay.stdout }), "line"))[0]);
    const code = randomBytes(16).toString("hex");
    await main.evaluate(
      async ({ code, port }) => {
        await window.shareStreamDesktop.request("/api/rooms", "POST", {
          code,
          name: "Studio monitor test",
          host: "127.0.0.1",
          port,
        });
        window.stereoBlocks = 0;
        const start = AudioBufferSourceNode.prototype.start;
        AudioBufferSourceNode.prototype.start = function (...args) {
          const buffer = this.buffer;
          if (buffer && buffer.numberOfChannels === 2 && buffer.length === 480) {
            const crossings = Array.from({ length: 2 }, (_, c) => {
              const samples = buffer.getChannelData(c);
              return samples.reduce(
                (n, v, i) => n + Number(v > 0 && i > 0 && samples[i - 1] <= 0),
                0,
              );
            });
            if (crossings[0] >= 9 && crossings[0] <= 11 && crossings[1] >= 14 && crossings[1] <= 16)
              ++window.stereoBlocks;
          }
          return start.apply(this, args);
        };
      },
      { code, port },
    );
    await main.getByRole("button", { name: "Listen to mix", exact: true }).click();
    sender = spawn(
      join(root, build, "stream_probe"),
      ["--room", code, "--port", String(port), "--seconds", "4", "--remote-peer", "1"],
      { stdio: "ignore" },
    );
    const finished = once(sender, "close");
    await expect.poll(() => main.evaluate(() => window.stereoBlocks)).toBeGreaterThan(25);
    assert.equal((await finished)[0], 0);
    await main.getByRole("button", { name: "Stop listening", exact: true }).click();
    await main.getByRole("button", { name: "Listen to mix", exact: true }).waitFor();
  } finally {
    sender?.kill();
    relay.kill();
  }
};
