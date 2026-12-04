// Exercise the packaged audio path with a real UDP relay and a stereo test sender.
const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const { createServer } = require("node:http");
const { once } = require("node:events");
const { createInterface } = require("node:readline");
const { randomBytes } = require("node:crypto");
const { readFile, writeFile, utimes } = require("node:fs/promises");
const { join } = require("node:path");

module.exports = async function testRoomMusic(application, main, root, build, expect, env) {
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
  const plugins = [];
  let lease;
  let hidePlugin = false;
  const presence = createServer(async (req, res) => {
    const parts = [];
    for await (const part of req) parts.push(part);
    if (hidePlugin) {
      res.writeHead(503).end();
      return;
    }
    const response = await fetch(env.SHARE_STREAM_DIRECTORY_URL + "/api/presence", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: Buffer.concat(parts),
    });
    res.writeHead(response.status).end(await response.text());
  });
  try {
    presence.listen(0, "127.0.0.1");
    await once(presence, "listening");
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
        window.stereoBlocks = [0, 0];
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
              ++window.stereoBlocks[0];
            if (crossings[0] >= 4 && crossings[0] <= 6 && crossings[1] >= 9 && crossings[1] <= 11)
              ++window.stereoBlocks[1];
          }
          return start.apply(this, args);
        };
      },
      { code, port },
    );
    const profile = env.SHARE_STREAM_ACCOUNT_FILE;
    const other = profile + ".producer";
    const copy = JSON.parse(await readFile(profile, "utf8"));
    copy.accounts.find((a) => a.user.id === copy.active).user.name = "Bass producer";
    copy.musicRoom.participant = copy.room.participant = randomBytes(16).toString("hex");
    await writeFile(other, JSON.stringify(copy), { mode: 0o600 });
    await writeFile(other + ".desktop", String(process.pid));
    lease = setInterval(
      () => void utimes(other + ".desktop", new Date(), new Date()).catch(() => {}),
      1000,
    );
    function startPlugin(file, frequency) {
      plugins.push(
        spawn(
          join(root, build, "processor_tests_artefacts/Release/processor_tests"),
          ["--watch-desktop-exit", file + ".ready", String(frequency)],
          {
            env: {
              ...env,
              SHARE_STREAM_ACCOUNT_FILE: file,
              SHARE_STREAM_PRESENCE_URL:
                file === other
                  ? `http://127.0.0.1:${presence.address().port}/`
                  : env.SHARE_STREAM_DIRECTORY_URL + "/api/presence",
            },
            stdio: "ignore",
          },
        ),
      );
    }
    startPlugin(profile, 1000);
    startPlugin(other, 500);
    const first = main.getByRole("group", { name: "DAW stream from desktop_test", exact: true });
    const second = main.getByRole("group", { name: "DAW stream from Bass producer", exact: true });
    const button = (row, mute) =>
      row.getByRole("button", { name: new RegExp("^" + (mute ? "Mute" : "Unmute") + " DAW") });
    const blocks = () => main.evaluate(() => [...window.stereoBlocks]);
    const receive = async (index) => {
      const before = (await blocks())[index];
      await expect.poll(async () => (await blocks())[index]).toBeGreaterThan(before + 15);
    };
    await first.waitFor();
    await expect(first.locator(".daw-host")).toHaveText("processor_tests");
    await second.waitFor();
    await expect
      .poll(async () => Number(await second.getByRole("meter").getAttribute("aria-valuenow")))
      .toBeGreaterThan(-60);
    await button(first, false).click();
    await receive(0);
    assert.equal((await blocks())[1], 0);
    await button(second, false).click();
    await receive(1);
    await receive(0);
    // Exceed the registry TTL while the second sender continues sending real UDP audio.
    hidePlugin = true;
    await new Promise((resolve) => setTimeout(resolve, 10500));
    await expect(button(second, true)).toBeVisible();
    await receive(1);
    hidePlugin = false;
    const panelReady = application.waitForEvent("window");
    await main.getByRole("button", { name: "Participants window" }).click();
    const panel = await panelReady;
    await panel
      .getByRole("button", { name: "Mute DAW audio from desktop_test", exact: true })
      .click();
    await button(first, false).waitFor();
    await panel.getByRole("button", { name: "Close", exact: true }).click();
    await receive(1);
    const muted = (await blocks())[0];
    await receive(1);
    assert.equal((await blocks())[0], muted);
    // Room selection must detach both receivers. The running local sender follows Chat.
    const next = randomBytes(16).toString("hex");
    await main.evaluate(
      ({ next, port }) =>
        window.shareStreamDesktop.request("/api/rooms", "POST", {
          code: next,
          name: "Next monitor room",
          host: "127.0.0.1",
          port,
        }),
      { next, port },
    );
    await main.getByRole("heading", { name: "Next monitor room", level: 1 }).waitFor();
    await expect(second).toHaveCount(0);
    await button(first, false).click();
    await receive(0);
    await main.getByRole("navigation").getByRole("button", { name: "Studio monitor test" }).click();
    await main.getByRole("heading", { name: "Studio monitor test", level: 1 }).waitFor();
    await button(first, false).waitFor();
    await receive(1);
  } finally {
    presence.close();
    clearInterval(lease);
    for (const plugin of plugins) plugin.kill();
    relay.kill();
  }
};
