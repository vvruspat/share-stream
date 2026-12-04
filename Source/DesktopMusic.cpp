#include "DesktopMusic.h"
#include "StreamEngine.h"
#include <chrono>
#include <iostream>

namespace sharestream {
// The desktop app plays these planar 10 ms blocks through its own audio output.
// The helper never opens a microphone, device window or second application.
int receiveDesktopMusic(std::istream& input, std::ostream& output) {
    std::string line;
    if (!std::getline(input, line) || line.size() > 4096) return 1;
    const auto route = juce::JSON::parse(line);
    Connection config;
    config.code = route["code"].toString().toStdString();
    config.host = route["host"].toString().toStdString();
    config.port = static_cast<int>(route["port"]);
    config.role = Role::receive;
    config.jitterMs = static_cast<int>(route.getProperty("bufferMs",40));
    if(config.jitterMs < 5 || config.jitterMs > 100)return 1;
    if (route.hasProperty("sender")) {
        const auto sender = route["sender"].toString();
        if (sender.length() != 32 || !sender.containsOnly("0123456789abcdef")) return 1;
        Id id {};
        for (int i = 0; i < 16; ++i) id[i] = static_cast<uint8_t>(sender.substring(2*i, 2*i+2).getHexValue32());
        config.selectedSender = id;
    }
    if (!parseRoom(config.code) || config.host.empty() || config.port < 1 || config.port > 65535) return 1;
    constexpr int frames = 480;
    StreamEngine engine;
    engine.prepare(48000, frames);
    if (!engine.connect(config)) return 1;
    // One float of stream status followed by left and right Float32 samples.
    std::array<float, 1 + 2 * frames> block{};
    float* channels[] = {block.data() + 1, block.data() + 1 + frames};
    auto deadline = std::chrono::steady_clock::now();
    uint64_t previousPackets = 0;
    for (unsigned tick = 0; output.good(); ++tick) {
        if (tick % 25 == 0) {
            const auto stats = engine.statistics();
            if (!stats.error.empty()) return 1;
            block[0] = stats.packets > previousPackets ? 1.0f : 0.0f;
            previousPackets = stats.packets;
        }
        std::fill(block.begin() + 1, block.end(), 0.0f);
        engine.process(channels, 2, frames);
        output.write(reinterpret_cast<const char*>(block.data()), sizeof(block));
        output.flush();
        deadline = std::max(deadline + std::chrono::milliseconds(10), std::chrono::steady_clock::now());
        std::this_thread::sleep_until(deadline);
    }
    return 0;
}
}
