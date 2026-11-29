#include "StreamEngine.h"
#include "AudioCodec.h"
#include <monocypher.h>
#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <map>
#include "NetworkSocket.h"
#if defined(__APPLE__)
#include <pthread.h>
#endif

namespace sharestream {
using Clock = std::chrono::steady_clock;
static double milliseconds() { return std::chrono::duration<double, std::milli>(Clock::now().time_since_epoch()).count(); }
struct StreamEngine::Session {
    Connection config;
    Room room;
    Id peer {};
    double rate = 48000;
    int block = 512;
    AudioRing<> sendQueue, receiveQueue;
    std::atomic<bool> stop {false}, relay {false}, partner {false};
    std::atomic<bool> direct {false};
    std::atomic<double> directRtt {0};
    std::atomic<int> peers {0}, directPeers {0};
    std::atomic<double> jitterMs {0};
    std::atomic<double> rtt {0}, lastRelay {0};
    std::atomic<uint64_t> packets {0}, lost {0}, underruns {0}, overruns {0}, rejected {0};
    std::atomic<uint64_t> late {0};
    std::atomic<float> inputPeak {0}, outputPeak {0};
    std::atomic<AudioQuality> requestedQuality {AudioQuality::float32}, activeQuality {AudioQuality::float32};
    std::atomic<bool> qualityNegotiated {false};
    AudioCodec codec;
    std::thread worker;
    juce::WindowedSincInterpolator receiveL, receiveR;
    bool primed = false;
    float fade = 0;
    double averageFill = 0;
    ~Session() { crypto_wipe(room.key.data(), room.key.size()); }
};
StreamEngine::StreamEngine() = default;
StreamEngine::~StreamEngine() { disconnect(); }
void StreamEngine::setError(const std::string& text) { std::lock_guard lock(errorMutex); error = text; }
bool StreamEngine::connect(const Connection& config) {
    std::lock_guard lock(controlMutex);
    disconnectLocked();
    const auto room = parseRoom(config.code);
    if (!room) { setError("Room code must contain 32 hexadecimal characters."); return false; }
    if (config.host.empty() || config.port < 1 || config.port > 65535) { setError("Enter a server and valid UDP port."); return false; }
    if (hostRate < 8000 || hostRate > 192000) { setError("Use a sample rate between 8 and 192 kHz."); return false; }
    if (!validQuality(static_cast<int>(config.quality))) {setError("Choose a supported streaming quality.");return false;}
    current = std::make_unique<Session>();
    auto& s = *current;
    if(!s.codec.valid()) {current.reset();setError("Cannot initialize the audio codec.");return false;}
    s.config = config; s.config.jitterMs = std::clamp(config.jitterMs, 5, 100);
    s.jitterMs.store(s.config.jitterMs);
    s.requestedQuality.store(config.quality);
    s.room = *room; s.rate = hostRate; s.block = maxBlock;
    randomBytes(s.peer.data(), s.peer.size());
    setError("");
    s.worker = std::thread([this, ptr=&s] { run(ptr); });
    active.store(&s);
    return true;
}
void StreamEngine::disconnectLocked() {
    active.exchange(nullptr);
    if (current) {
        current->stop.store(true);
        if (current->worker.joinable()) current->worker.join();
        while (audioReaders.load() != 0) std::this_thread::sleep_for(std::chrono::milliseconds(1));
        current.reset();
    }
}
void StreamEngine::disconnect() { std::lock_guard lock(controlMutex); disconnectLocked(); }
void StreamEngine::prepare(double rate, int block) {
    std::lock_guard lock(controlMutex);
    if (hostRate == rate && maxBlock == std::max(1, block)) return;
    if (current) { disconnectLocked(); setError("Audio device changed. Press Connect again."); }
    hostRate = rate; maxBlock = std::max(1, block);
}
bool StreamEngine::isRunning() const noexcept { return active.load() != nullptr; }
void StreamEngine::setQuality(AudioQuality quality) {
    if(!validQuality(static_cast<int>(quality)))return;
    std::lock_guard lock(controlMutex);
    if(current)current->requestedQuality.store(quality);
}
Statistics StreamEngine::statistics() const {
    std::lock_guard lock(controlMutex);
    Statistics out;
    if (auto* s = active.load()) {
        out.peerId=s->peer; out.running=true; out.relay=s->relay.load(); out.peer=s->partner.load(); out.rttMs=s->rtt.load();
        out.peers=s->peers.load();out.directPeers=s->directPeers.load();
        out.direct=s->direct.load();out.directRttMs=s->directRtt.load();
        out.jitterMs=s->jitterMs.load();
        out.packets=s->packets.load(); out.lost=s->lost.load(); out.underruns=s->underruns.load(); out.overruns=s->overruns.load(); out.rejected=s->rejected.load();
        out.late=s->late.load();
        out.inputPeak=s->inputPeak.load(); out.outputPeak=s->outputPeak.load();
        out.activeQuality=s->activeQuality.load();out.qualityNegotiated=s->qualityNegotiated.load();
    }
    { std::lock_guard errorLock(errorMutex); out.error=error; }
    return out;
}

void StreamEngine::process(float* const* audio, int numChannels, int numSamples) noexcept {
    audioReaders.fetch_add(1);
    auto* s = active.load();
    if (s == nullptr || numChannels < 1) { audioReaders.fetch_sub(1); return; }
    if (s->config.role == Role::send) {
        float peak = 0;
        for (int offset=0; offset<numSamples; offset+=256) {
            std::array<Stereo, 256> samples {};
            const int n=std::min(256, numSamples-offset);
            for(int i=0; i<n; ++i) {
                float l=audio[0][offset+i], r=audio[numChannels>1 ? 1 : 0][offset+i];
                l=std::isfinite(l) ? l : 0; r=std::isfinite(r) ? r : 0;
                samples[i]={l,r}; peak=std::max({peak,std::abs(l),std::abs(r)});
            }
            if (!s->sendQueue.push(samples.data(), static_cast<size_t>(n))) s->overruns.fetch_add(1);
        }
        s->inputPeak.store(peak);
        // Sender is a transparent insert: only the original local input is sent.
    } else {
        for(int ch=0; ch<numChannels; ++ch) std::fill_n(audio[ch], numSamples, 0.0f);
        const int threshold=std::max(240, static_cast<int>(std::ceil(s->block*48000.0/s->rate))+120);
        size_t fill=s->receiveQueue.available();
        if (!s->primed && fill >= static_cast<size_t>(threshold)) {
            s->primed=true; s->receiveL.reset(); s->receiveR.reset(); s->fade=0; s->averageFill=threshold;
        }
        if (fill > static_cast<size_t>(threshold+2400)) {
            s->receiveQueue.discard(fill-static_cast<size_t>(threshold));
            s->receiveL.reset(); s->receiveR.reset(); s->fade=0; s->overruns.fetch_add(1);
        }
        float peak=0;
        if (s->primed) {
            s->averageFill = s->averageFill*0.99 + static_cast<double>(fill)*0.01;
            const double correction=std::clamp((s->averageFill-threshold)*0.000002, -0.002, 0.002);
            const double ratio=(48000.0/s->rate)*(1.0+correction);
            for(int offset=0; offset<numSamples; offset+=128) {
                const int n=std::min(128, numSamples-offset);
                const size_t needed=static_cast<size_t>(std::ceil(n*ratio))+2;
                std::array<float, 1024> left {}, right {};
                std::array<float, 128> outL {}, outR {};
                if(s->receiveQueue.peek(left.data(),right.data(),needed)<needed) {
                    s->primed=false; s->fade=0; s->underruns.fetch_add(1); break;
                }
                const int used=s->receiveL.process(ratio,left.data(),outL.data(),n);
                s->receiveR.process(ratio,right.data(),outR.data(),n);
                s->receiveQueue.discard(static_cast<size_t>(used));
                for(int i=0; i<n; ++i) {
                    s->fade=std::min(1.0f,s->fade+1.0f/128.0f);
                    const float l=outL[i]*s->fade, r=outR[i]*s->fade;
                    audio[0][offset+i]=numChannels==1 ? (l+r)*0.5f : l;
                    if(numChannels>1) audio[1][offset+i]=r;
                    peak=std::max({peak,std::abs(l),std::abs(r)});
                }
            }
        }
        s->outputPeak.store(peak);
    }
    audioReaders.fetch_sub(1);
}

void StreamEngine::run(Session* s) {
#if defined(__APPLE__)
    pthread_set_qos_class_self_np(QOS_CLASS_USER_INTERACTIVE,0);
#endif
    net::Runtime runtime;
    if(!runtime.okay) { setError("Cannot initialize UDP networking."); return; }
    addrinfo hints {}; hints.ai_family=AF_INET; hints.ai_socktype=SOCK_DGRAM;
    addrinfo* address=nullptr;
    const auto port=std::to_string(s->config.port);
    if(getaddrinfo(s->config.host.c_str(),port.c_str(),&hints,&address)!=0) { setError("Cannot resolve server address."); return; }
    const auto fd=socket(address->ai_family,SOCK_DGRAM,0);
    if(fd==net::invalid) { freeaddrinfo(address); setError("Cannot create UDP socket."); return; }
    net::nonblocking(fd);
    // Best-effort EF marking for the time-critical music stream, above screen/voice.
    // Networks may ignore DSCP; failure here must never prevent streaming.
    const int musicTos=46<<2;
    net::option(fd,IPPROTO_IP,IP_TOS,musicTos);
#if defined(__APPLE__) && defined(SO_NET_SERVICE_TYPE)
    const int musicService=NET_SERVICE_TYPE_VO;
    net::option(fd,SOL_SOCKET,SO_NET_SERVICE_TYPE,musicService);
#endif
    sockaddr_in relayAddress=*reinterpret_cast<sockaddr_in*>(address->ai_addr);
    sockaddr_in local {};local.sin_family=AF_INET;local.sin_addr.s_addr=INADDR_ANY;
    if(bind(fd,reinterpret_cast<const sockaddr*>(&local),sizeof(local))!=0) {net::close(fd);freeaddrinfo(address);setError("Cannot bind UDP socket.");return;}
    freeaddrinfo(address);
    int bytes=262144; net::option(fd,SOL_SOCKET,SO_RCVBUF,bytes);
    auto sendControl=[&](Kind kind,uint64_t sequence=0) {
        auto wire=control({kind,s->config.role,s->room.id,s->peer,sequence});
        net::send(fd,wire.data(),wire.size(),relayAddress);
    };
    juce::WindowedSincInterpolator sendL,sendR;
    const double ratio=s->rate/48000.0;
    uint64_t sendSequence=0,expected=0,highestReceived=0;
    double lastHello=-10000,lastPing=-10000,playAt=0,lastAudio=0,lastDirectProbe=-10000;
    double lastCapabilitiesSent=-10000;
    uint64_t capabilitiesSequence=0;
    struct Path { sockaddr_in address {};double endpointAt=0,directAt=-10000,capsAt=-10000;uint64_t capsSequence=0;uint8_t qualities=1; };
    std::map<Id,Path> paths;
    // An all-zero selector requests the room's older sender, which publishes no peer ID.
    const bool specificSender = s->config.selectedSender && *s->config.selectedSender != Id{};
    bool targetedRelay=false;
    int peerCount=0;
    const auto sameAddress=[](const sockaddr_in& a,const sockaddr_in& b){return a.sin_addr.s_addr==b.sin_addr.s_addr && a.sin_port==b.sin_port;};
    bool playing=false,haveStream=false;
    double adaptiveJitter=s->config.jitterMs,averageAhead=adaptiveJitter/2.5;
    Id sender {};
    struct Pending { uint64_t sequence=UINT64_MAX; AudioPacket audio {};std::optional<EncodedFrame> encoded; };
    std::array<Pending,256> jitter;
    Stereo lastSample {};
    bool concealed=false;
    AudioQuality lastDecodedQuality=AudioQuality::float32;
    while(!s->stop.load()) {
        const double now=milliseconds();
        if(now-lastHello>=1000) { sendControl(Kind::hello); lastHello=now; }
        if(s->relay.load() && now-lastPing>=500) { sendControl(Kind::ping,static_cast<uint64_t>(now*1000)); lastPing=now; }
        if(now-s->lastRelay.load()>3000) { s->relay.store(false); if(!s->direct.load())s->partner.store(false); }
        for(auto i=paths.begin();i!=paths.end();) {
            if(now-i->second.endpointAt>2500 && now-i->second.directAt>1500)i=paths.erase(i);else ++i;
        }
        int directCount=0;
        for(const auto& [id,path]:paths)if(s->config.preferDirect && now-path.directAt<1500)++directCount;
        s->peers.store(peerCount);s->directPeers.store(directCount);
        s->direct.store(peerCount>0 && directCount==peerCount);
        if(directCount>0)s->partner.store(true);
        if(s->relay.load() && s->partner.load() && !paths.empty() && now-lastCapabilitiesSent>=500) {
            const auto caps=encryptCapabilities({Kind::capabilities,s->config.role,s->room.id,s->peer,++capabilitiesSequence},s->room.key);
            net::send(fd,caps.data(),caps.size(),relayAddress);lastCapabilitiesSent=now;
        }
        if(s->config.preferDirect && !paths.empty() && now-lastDirectProbe>=250) {
            auto probe=encryptProbe({Kind::directPing,s->config.role,s->room.id,s->peer,static_cast<uint64_t>(now*1000)},s->room.key);
            for(const auto& [id,path]:paths)net::send(fd,probe.data(),probe.size(),path.address);
            lastDirectProbe=now;
        }
        net::wait(fd);
        // Bounded drain prevents a busy socket from starving audio transmission.
        for(int received=0; received<64; ++received) {
            std::array<uint8_t,1200> wire {};
            sockaddr_in source {};
            const auto n=net::receive(fd,wire.data(),wire.size(),source);
            if(n<=0) break;
            auto h=readHeader(wire.data(),static_cast<size_t>(n));
            if(!h || h->room!=s->room.id) continue;
            const bool fromRelay=sameAddress(source,relayAddress);
            const bool own=h->peer==s->peer && h->role==s->config.role;
            if(h->kind==Kind::endpoint && fromRelay && own && n==80) {
                Id candidate {};std::copy_n(wire.data()+54,16,candidate.begin());
                if (specificSender && candidate != *s->config.selectedSender) continue;
                sockaddr_in endpoint {};endpoint.sin_family=AF_INET;
                std::memcpy(&endpoint.sin_addr.s_addr,wire.data()+48,4);std::memcpy(&endpoint.sin_port,wire.data()+52,2);
                if(endpoint.sin_port && endpoint.sin_addr.s_addr && candidate!=s->peer) {
                    if(!paths.contains(candidate) && paths.size()>=static_cast<size_t>(maxParticipants-1)) {
                        const auto oldest=std::min_element(paths.begin(),paths.end(),[](const auto& a,const auto& b){return a.second.endpointAt<b.second.endpointAt;});
                        paths.erase(oldest);
                    }
                    auto& path=paths[candidate];if(!sameAddress(endpoint,path.address))path.directAt=-10000;
                    path.address=endpoint;path.endpointAt=milliseconds();
                }
                continue;
            }
            if((h->kind==Kind::directPing || h->kind==Kind::directPong) && s->config.preferDirect && paths.contains(h->peer) && h->role!=s->config.role) {
                if(!authenticateProbe(wire.data(),static_cast<size_t>(n),s->room.key))continue;
                if(h->kind==Kind::directPing) {
                    auto response=encryptProbe({Kind::directPong,s->config.role,s->room.id,s->peer,h->sequence},s->room.key);
                    net::send(fd,response.data(),response.size(),source);
                } else {
                    const double rtt=milliseconds()-h->sequence/1000.0;
                    if(rtt>=0 && rtt<1500) {paths[h->peer].directAt=milliseconds();paths[h->peer].address=source;s->directRtt.store(rtt);s->partner.store(true);}
                }
                continue;
            }
            if(h->kind!=Kind::audio && h->kind!=Kind::encodedAudio && !fromRelay)continue;
            if(h->kind==Kind::capabilities && fromRelay && paths.contains(h->peer) && h->role!=s->config.role) {
                const auto formats=decryptCapabilities(wire.data(),static_cast<size_t>(n),s->room.key);
                if(formats && h->sequence>paths[h->peer].capsSequence) {
                    auto& path=paths[h->peer];path.qualities=*formats;path.capsSequence=h->sequence;path.capsAt=milliseconds();
                }
                continue;
            }
            if(h->kind==Kind::cookie && own && n==controlBytes) {
                const bool multiple = h->sequence == multiSenderVersion;
                writeHeader(wire.data(), {Kind::join, s->config.role, s->room.id, s->peer, multiple ? multiSenderVersion : groupVersion});
                size_t joinBytes = controlBytes;
                if (multiple && s->config.selectedSender) {
                    std::copy(s->config.selectedSender->begin(), s->config.selectedSender->end(), wire.begin() + controlBytes);
                    joinBytes += s->config.selectedSender->size();
                }
                net::send(fd, wire.data(), joinBytes, relayAddress);
            } else if(h->kind==Kind::ready && own && n==controlBytes) {
                if(wire[48]==2) { setError("Role already in use. Your partner must select the opposite role."); s->relay.store(false); }
                else if(wire[48]==4) {setError("Update the music sender to use a group room.");s->relay.store(false);}
                else if(wire[48]==3) { setError("Server capacity reached. Try again shortly."); s->relay.store(false); }
                else { s->relay.store(true); s->lastRelay.store(milliseconds()); peerCount=wire[49];targetedRelay=wire[50]==1;s->partner.store(peerCount>0); setError(""); }
            } else if(h->kind==Kind::pong && own && n==controlBytes) {
                s->rtt.store(std::max(0.0,milliseconds()-h->sequence/1000.0)); s->lastRelay.store(milliseconds());
                peerCount=wire[49];targetedRelay=wire[50]==1;s->partner.store(peerCount>0);
            } else if((h->kind==Kind::audio || h->kind==Kind::encodedAudio) && s->config.role==Role::receive && h->peer!=s->peer) {
                if (specificSender && h->peer != *s->config.selectedSender) continue;
                AudioPacket decoded {};std::optional<EncodedFrame> encoded;
                if(h->kind==Kind::encodedAudio) {
                    encoded=decryptFrame(wire.data(),static_cast<size_t>(n),s->room.key);
                    if(!encoded || !s->codec.validFrame(*encoded)) {s->rejected.fetch_add(1);continue;}
                } else if(!decrypt(wire.data(),static_cast<size_t>(n),s->room.key,decoded)) { s->rejected.fetch_add(1); continue; }
                const double arrived=milliseconds();
                if(!haveStream || sender!=h->peer) {
                    haveStream=true; sender=h->peer; expected=h->sequence; highestReceived=h->sequence; playing=true;
                    playAt=arrived+adaptiveJitter;averageAhead=adaptiveJitter/2.5;
                    for(auto& slot:jitter) slot.sequence=UINT64_MAX;
                    lastSample={}; concealed=false;
                    s->codec.resetDecoder();lastDecodedQuality=AudioQuality::float32;
                }
                if(h->sequence<expected) {
                    // Only a previously unseen late sequence may grow the buffer.
                    // A duplicate/replay cannot keep increasing the playout delay.
                    if(h->sequence>highestReceived && playing) {
                        const double deadline=playAt-static_cast<double>(expected-h->sequence)*2.5;
                        const double extra=std::clamp(arrived-deadline+5.0,0.0,250.0-adaptiveJitter);
                        adaptiveJitter+=extra;playAt+=extra;s->jitterMs.store(adaptiveJitter);
                    }
                    highestReceived=std::max(highestReceived,h->sequence);
                    s->late.fetch_add(1);continue;
                }
                highestReceived=std::max(highestReceived,h->sequence);
                if(h->sequence-expected>=256) {
                    expected=h->sequence; playAt=arrived+adaptiveJitter; playing=true;
                    for(auto& slot:jitter) slot.sequence=UINT64_MAX;
                }
                auto& slot=jitter[h->sequence%jitter.size()];
                if(slot.sequence==h->sequence) continue;
                slot={h->sequence,decoded,std::move(encoded)}; lastAudio=arrived;
                s->packets.fetch_add(1);
            }
        }
        if(s->config.role==Role::send && (s->relay.load() || directCount>0)) {
            const auto requested=s->requestedQuality.load();
            const bool negotiated=s->partner.load() && peerCount>0 && paths.size()==static_cast<size_t>(peerCount)
                && std::all_of(paths.begin(),paths.end(),[&](const auto& item){return now-item.second.capsAt<2000 && (item.second.qualities&(1u<<static_cast<int>(requested)));});
            const auto quality=negotiated?requested:AudioQuality::float32;
            s->qualityNegotiated.store(negotiated);s->activeQuality.store(quality);
            const int inputCount=static_cast<int>(std::ceil(packetFrames*ratio))+2;
            const size_t maxBacklog=static_cast<size_t>(s->rate*0.05);
            if(s->sendQueue.available()>maxBacklog) {
                s->sendQueue.discard(s->sendQueue.available()-static_cast<size_t>(inputCount));
                sendL.reset(); sendR.reset(); s->overruns.fetch_add(1);
            }
            for(int burst=0;burst<16;++burst) {
                const bool exact=s->rate==48000.0;
                const int need=exact ? packetFrames : inputCount;
                if(s->sendQueue.available()<static_cast<size_t>(need)) break;
                std::array<float,1024> left {},right {};
                std::array<float,packetFrames> outL {},outR {};
                s->sendQueue.peek(left.data(),right.data(),static_cast<size_t>(need));
                int consumed=packetFrames;
                if(exact) { std::copy_n(left.begin(),packetFrames,outL.begin()); std::copy_n(right.begin(),packetFrames,outR.begin()); }
                else { consumed=sendL.process(ratio,left.data(),outL.data(),packetFrames); sendR.process(ratio,right.data(),outR.data(),packetFrames); }
                s->sendQueue.discard(static_cast<size_t>(consumed));
                AudioPacket packet;
                for(int i=0;i<packetFrames;++i) packet[i]={outL[i],outR[i]};
                const auto frame=s->codec.encode(quality,packet);
                std::vector<uint8_t> wire;
                if(quality==AudioQuality::float32) {
                    const auto packetWire=encrypt({Kind::audio,Role::send,s->room.id,s->peer,sendSequence++},s->room.key,packet);
                    wire.assign(packetWire.begin(),packetWire.end());
                } else wire=encryptFrame({Kind::encodedAudio,Role::send,s->room.id,s->peer,sendSequence++},s->room.key,frame);
                if(wire.empty()){s->rejected.fetch_add(1);continue;}
                bool relayNeeded=paths.size()<static_cast<size_t>(peerCount);
                for(const auto& [id,path]:paths) {
                    if(s->config.preferDirect && now-path.directAt<1500)net::send(fd,wire.data(),wire.size(),path.address);
                    else if(targetedRelay) {
                        std::vector<uint8_t> forwarded(64+wire.size());
                        writeHeader(forwarded.data(),{Kind::forward,Role::send,s->room.id,s->peer,0});
                        std::copy(id.begin(),id.end(),forwarded.begin()+48);std::copy(wire.begin(),wire.end(),forwarded.begin()+64);
                        net::send(fd,forwarded.data(),forwarded.size(),relayAddress);
                    } else relayNeeded=true;
                }
                if(relayNeeded || paths.empty())net::send(fd,wire.data(),wire.size(),relayAddress);
                s->packets.fetch_add(1);
            }
        }
        if(s->config.role==Role::receive && playing) {
            const double time=milliseconds();
            if(time-lastAudio>500 || time-playAt>100) {
                // A stopped host/network cannot leave old sound queued indefinitely.
                playing=false; expected=highestReceived+1;
                for(auto& slot:jitter) slot.sequence=UINT64_MAX;
            } else {
                for(int batch=0;batch<32 && time>=playAt;++batch) {
                    AudioPacket packet {};
                    auto& slot=jitter[expected%jitter.size()];
                    bool present=slot.sequence==expected;
                    if(present) {
                        const auto quality=slot.encoded?slot.encoded->quality:AudioQuality::float32;
                        if(quality!=lastDecodedQuality && quality==AudioQuality::opus320)s->codec.resetDecoder();
                        if(slot.encoded) {
                            if(!s->codec.decode(*slot.encoded,packet)) {present=false;s->rejected.fetch_add(1);}
                        } else packet=slot.audio;
                        lastDecodedQuality=quality;s->activeQuality.store(quality);
                        slot.sequence=UINT64_MAX;
                    }
                    if(present) {
                        if(concealed) for(int i=0;i<packetFrames;++i) { const float f=float(i+1)/packetFrames; packet[i].left*=f; packet[i].right*=f; }
                        lastSample=packet.back(); concealed=false;
                    } else {
                        if(lastDecodedQuality==AudioQuality::opus320)s->codec.conceal();
                        // Fade a missing frame to zero instead of looping stale audio.
                        for(int i=0;i<packetFrames;++i) { const float f=1.0f-float(i+1)/packetFrames; packet[i]={lastSample.left*f,lastSample.right*f}; }
                        lastSample={}; concealed=true; s->lost.fetch_add(1);
                    }
                    if(!s->receiveQueue.push(packet.data(),packet.size())) s->overruns.fetch_add(1);
                    const double ahead=highestReceived>=expected ? static_cast<double>(highestReceived-expected) : 0.0;
                    averageAhead=averageAhead*0.999+ahead*0.001;
                    const double clockCorrection=std::clamp((averageAhead-adaptiveJitter/2.5)*0.0001,-0.001,0.001);
                    ++expected; playAt+=2.5*(1.0-clockCorrection);
                }
            }
        }
        // Resume a paused sender without accepting packets already played.
        if(s->config.role==Role::receive && haveStream && !playing && milliseconds()-lastAudio<100) {
            playing=true; playAt=milliseconds()+adaptiveJitter;
            // Find the earliest packet retained after the pause.
            uint64_t next=UINT64_MAX;
            for(const auto& slot:jitter) if(slot.sequence>=expected) next=std::min(next,slot.sequence);
            if(next!=UINT64_MAX) expected=next;
        }
    }
    sendControl(Kind::leave); net::close(fd);
}
}
