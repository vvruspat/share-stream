#include "PluginProcessor.h"
#include "PluginEditor.h"
#include "Invitation.h"
#include "AccountStore.h"

static juce::AudioProcessorValueTreeState::ParameterLayout monitorParameters(ShareStreamProcessor::Routing routing) {
    juce::AudioProcessorValueTreeState::ParameterLayout layout;
    auto addGain = [&](const char* id, const char* name) {
        layout.add(std::make_unique<juce::AudioParameterFloat>(juce::ParameterID(id,1),name,
            juce::NormalisableRange<float>(-60.0f,6.0f,0.1f),0.0f,
            juce::AudioParameterFloatAttributes().withLabel("dB")
                .withStringFromValueFunction([](float db,int){return db<=-60?juce::String("Mute"):juce::String(db,1)+" dB";})
                .withValueFromStringFunction([](const juce::String& value){return value.equalsIgnoreCase("Mute")?-60.0f:value.getFloatValue();})));
    };
    if (routing == ShareStreamProcessor::Routing::desktop) addGain("streamGainDb", "Stream volume");
    else {
        addGain("sendMonitorDb","Send monitor");
        addGain("listenMonitorDb","Listen monitor");
    }
    return layout;
}
static float monitorLevel(const std::atomic<float>* value) {
    const auto db=value->load();
    // JUCE's normalized parameter round trip can turn the 0 dB default into a
    // few micro-dB. Preserve the original bit-exact Send passthrough at unity.
    if(!std::isfinite(db) || std::abs(db)<0.0001f)return 1.0f;
    return db<=-60.0f ? 0.0f : juce::Decibels::decibelsToGain(db);
}
static juce::String dawName() {
    const juce::PluginHostType host;
    if (host.isLogic()) return "Logic Pro";
    if (host.type != juce::PluginHostType::UnknownHost) return host.getHostDescription();
    const auto name = juce::File::getSpecialLocation(juce::File::hostApplicationPath)
                              .getFileNameWithoutExtension().substring(0, 64).trim();
    return name.isEmpty() || name.startsWithIgnoreCase("AUHostingService") ? "DAW" : name;
}
ShareStreamProcessor::ShareStreamProcessor(Routing routing)
  : AudioProcessor(BusesProperties().withInput("Input",juce::AudioChannelSet::stereo(),true)
                                   .withOutput("Output",juce::AudioChannelSet::stereo(),true)),
    juce::Thread("Share Stream desktop session"), parameters(*this,nullptr,"Monitor",monitorParameters(routing)), directory(routing==Routing::receiver), routingMode(routing), presence([this] {
      std::lock_guard lock(lifecycle);
      const auto c=configuration();const auto s=statistics();
      const auto token=participantToken();
      if(token.isEmpty() || (followsDesktop() && !s.running))return juce::var();
      auto* value=new juce::DynamicObject;
      const juce::String roomLabel="ShareStream-call-room-v1:"+juce::String(c.code);
      value->setProperty("room",juce::SHA256(roomLabel.toRawUTF8(),roomLabel.getNumBytesAsUTF8()).toHexString());
      value->setProperty("token",token);const auto name=followsDesktop()?desktopName:directory.name();if(name.isNotEmpty())value->setProperty("name",name);value->setProperty("source","plugin");value->setProperty("connected",s.running);
      const auto status = sharestream::ParticipantPresence::musicStatus(s, c.role == sharestream::Role::send);
      const bool detail = status.startsWith("waiting-") || status == "connection-error";
      value->setProperty("music", s.running ? juce::var(detail ? juce::String("connecting") : status) : juce::var());
      if (detail) value->setProperty("musicDetail", status);
      if (c.role == sharestream::Role::send && s.running) {
          value->setProperty("daw", dawName());
          value->setProperty("bufferMs", c.jitterMs);
          value->setProperty("streamId", juce::String::toHexString(s.peerId.data(), static_cast<int>(s.peerId.size()), 0));
          value->setProperty("musicPeak", presencePeak.exchange(0.0f, std::memory_order_relaxed));
      }
      return juce::var(value);
    }) {
    if(!followsDesktop())config.code=sharestream::newRoomCode();
    if(followsDesktop()) sendMonitorValue=parameters.getRawParameterValue("streamGainDb");
    else {
        sendMonitorValue=parameters.getRawParameterValue("sendMonitorDb");
        listenMonitorValue=parameters.getRawParameterValue("listenMonitorDb");
    }
    if(!followsDesktop() && standalone()) config.role=sharestream::Role::receive;
    listen.store(config.role==sharestream::Role::receive);
    if(followsDesktop()) {
        syncDesktopRoute(true);
        startThread();
    } else if(sharestream::AccountStore::enabled()) {
        try {
            const auto stored=sharestream::AccountStore::read();
            const auto active=stored["active"].toString();
            const auto last=stored["transports"][juce::Identifier(active.isEmpty()?juce::String("guest"):active)]["receiver"];
            const auto shared=stored["room"];
            const auto room=shared.isObject() && (shared["accountId"].toString().isEmpty() || shared["accountId"]==stored["active"])?shared:last;
            if(sharestream::parseRoom(room["code"].toString().toStdString())) {
                config.code=room["code"].toString().toStdString();
                if(room["host"].toString().isNotEmpty())config.host=sharestream::canonicalRelayHost(room["host"].toString().toStdString());
                config.port=juce::jlimit(1,65535,static_cast<int>(room["port"]));
                if(!standalone())config.role=static_cast<int>(last["role"])==2?sharestream::Role::receive:sharestream::Role::send;
                config.jitterMs=juce::jlimit(5,100,last.hasProperty("jitter")?static_cast<int>(last["jitter"]):40);
                const int quality=last["quality"];if(sharestream::validQuality(quality))config.quality=static_cast<sharestream::AudioQuality>(quality);
                connectionRequested.store(static_cast<bool>(last["connected"]));
                listen.store(config.role==sharestream::Role::receive);
                for(const auto* id:{"sendMonitorDb","listenMonitorDb"})if(last.hasProperty(id)) {
                    auto* parameter=parameters.getParameter(id);parameter->setValueNotifyingHost(parameter->convertTo0to1(juce::jlimit(-60.0f,6.0f,static_cast<float>(last[id]))));
                }
            }
        } catch(const juce::String&) { /* Account UI can report a damaged store without stopping DAW construction. */ }
        startTimer(500);
    }
}
ShareStreamProcessor::~ShareStreamProcessor() {
    stopTimer();
    if(followsDesktop()){signalThreadShouldExit();juce::Thread::notify();stopThread(-1);}
    saveSession();
}
void ShareStreamProcessor::run() {
    while(!threadShouldExit()) {
        syncDesktopRoute();
        wait(250);
    }
}
void ShareStreamProcessor::prepareToPlay(double rate,int block) {
    std::lock_guard lock(lifecycle);
    activeWindowUs.store(static_cast<juce::int64>(std::max(1000000.0,3000000.0*block/std::max(1.0,rate))));
    prepared.store(true);
    meterSampleRate.store(rate);
    monitorGain.reset(rate,0.02);
    monitorGain.setCurrentAndTargetValue(monitorLevel(listen.load()?listenMonitorValue:sendMonitorValue));
    engine.prepare(rate,block);
    if(!followsDesktop() && connectionRequested.load() && !engine.isRunning()) {engine.connect(configuration());presence.activate();}
}
// DAWs can release and prepare audio when playback, monitoring, or the device
// changes. Retain the user's Connect intent; explicit Disconnect/state restore
// still stops it, and the next prepare re-establishes the same room.
void ShareStreamProcessor::releaseResources() { std::lock_guard lock(lifecycle);prepared.store(false);lastDawAudio.store(0);engine.disconnect(); meterTime.store(0); presencePeak.store(0); }
bool ShareStreamProcessor::isBusesLayoutSupported(const BusesLayout& layout) const {
    auto in=layout.getMainInputChannelSet(),out=layout.getMainOutputChannelSet();
    return (out==juce::AudioChannelSet::mono() || out==juce::AudioChannelSet::stereo()) &&
           (in==out || in.isDisabled() || (in==juce::AudioChannelSet::mono() && out==juce::AudioChannelSet::stereo()));
}
void ShareStreamProcessor::processBlock(juce::AudioBuffer<float>& audio,juce::MidiBuffer& midi) {
    juce::ScopedNoDenormals noDenormals;
    midi.clear();
    std::array<float,2> streamPeaks {};
    const bool listening=listen.load();
    if(listening) {
        audio.clear();
        engine.process(audio.getArrayOfWritePointers(),juce::jmin(audio.getNumChannels(),getTotalNumOutputChannels()),audio.getNumSamples());
    } else {
        const auto inputs=getTotalNumInputChannels(), outputs=juce::jmin(audio.getNumChannels(),getTotalNumOutputChannels());
        for(int ch=inputs;ch<outputs;++ch) {
            if(inputs>0) audio.copyFrom(ch,0,audio,0,0,audio.getNumSamples());
            else audio.clear(ch,0,audio.getNumSamples());
        }
        if(followsDesktop()) {
            const bool active=inputs>0 && outputs>0 && audio.getNumSamples()>0 && !isSuspended() && !isNonRealtime();
            lastDawAudio.store(active?static_cast<juce::int64>(juce::Time::getMillisecondCounterHiRes()*1000):0);
            monitorGain.setTargetValue(monitorLevel(sendMonitorValue));
            if(active) {
                std::array<float,256> left, right;
                float* channels[] = {left.data(), right.data()};
                const float* input[] = {audio.getReadPointer(0),audio.getReadPointer(std::min(1,outputs-1))};
                for(int offset=0; offset<audio.getNumSamples(); offset+=256) {
                    const int count=std::min(256,audio.getNumSamples()-offset);
                    for(int i=0;i<count;++i) {
                        const float gain=monitorGain.getNextValue();
                        for(int ch=0;ch<2;++ch) {
                            const float sample=input[ch][offset+i]*gain;
                            channels[ch][i]=sample;
                            streamPeaks[ch]=std::max(streamPeaks[ch],std::abs(sample));
                        }
                    }
                    engine.process(channels,2,count);
                }
            }
        } else engine.process(audio.getArrayOfWritePointers(),outputs,audio.getNumSamples());
    }
    // Capture/send always happens before local monitoring gain. Turning down
    // Send monitoring must never turn down the partner's stream.
    if(!followsDesktop()) {
        monitorGain.setTargetValue(monitorLevel(listening?listenMonitorValue:sendMonitorValue));
        for(int i=0;i<audio.getNumSamples();++i) {
            const float gain=monitorGain.getNextValue();
            for(int ch=0;ch<audio.getNumChannels();++ch)audio.getWritePointer(ch)[i]*=gain;
        }
    }
    // The sender meters the transmitted copy. The receiver meters local playback.
    float blockPeak = 0;
    for (int ch = 0; ch < 2; ++ch) {
        const auto peak = followsDesktop() ? streamPeaks[ch] : audio.getNumSamples() > 0 && audio.getNumChannels() > 0
            ? audio.getMagnitude(juce::jmin(ch, audio.getNumChannels()-1), 0, audio.getNumSamples()) : 0.0f;
        monitorPeak[ch].store(peak, std::memory_order_relaxed);
        if (std::isfinite(peak)) blockPeak = std::max(blockPeak, std::min(1.0f, peak));
    }
    // Hold short transients between presence heartbeats, including while a listener is muted.
    auto held = presencePeak.load(std::memory_order_relaxed);
    while (!listening && held < blockPeak &&
           !presencePeak.compare_exchange_weak(held, blockPeak, std::memory_order_relaxed)) {}
    meterTime.store(juce::Time::getMillisecondCounterHiRes()*1000,std::memory_order_release);
}
void ShareStreamProcessor::processBlockBypassed(juce::AudioBuffer<float>& audio,juce::MidiBuffer& midi) {
    lastDawAudio.store(0);
    meterTime.store(0);
    presencePeak.store(0);
    juce::AudioProcessor::processBlockBypassed(audio,midi);
}
sharestream::Connection ShareStreamProcessor::configuration() const { std::lock_guard lock(configMutex); return config; }
void ShareStreamProcessor::setConfiguration(const sharestream::Connection& value) {
    std::lock_guard guard(lifecycle);
    auto normalized=value;normalized.host=sharestream::canonicalRelayHost(normalized.host);
    if(followsDesktop()) {
        const auto selected=configuration();
        normalized.code=selected.code;normalized.host=selected.host;normalized.port=selected.port;normalized.role=sharestream::Role::send;
    }
    bool reconnect=false, roomChanged=false;
    { std::lock_guard lock(configMutex);reconnect=connectionRequested.load() && config.role!=normalized.role;roomChanged=config.code!=normalized.code || config.host!=normalized.host || config.port!=normalized.port; }
    if(roomChanged)directory.cancelBrowserHandoff();
    if(reconnect)engine.disconnect();
    { std::lock_guard lock(configMutex);config=normalized;listen.store(config.role==sharestream::Role::receive); }
    if(reconnect && prepared.load())connectionRequested.store(engine.connect(normalized));
    else engine.setQuality(value.quality);
    if(!restoring)saveSession(roomChanged);
}
bool ShareStreamProcessor::start() {
    std::lock_guard lock(lifecycle);
    if(followsDesktop())return false; // The DAW sender is controlled by audio callbacks and desktop presence.
    const bool connected=engine.connect(configuration()); connectionRequested.store(connected); if(connected)presence.activate();saveSession(true);return connected; }
void ShareStreamProcessor::stop() { std::lock_guard lock(lifecycle);if(followsDesktop())return;connectionRequested.store(false); engine.disconnect();if(!restoring)saveSession(); }
void ShareStreamProcessor::saveSession(bool selectRoom) {
    if(!sharestream::AccountStore::enabled() || restoring)return;
    try {
        const auto c=configuration();if(!sharestream::parseRoom(c.code))return;
        auto* session=new juce::DynamicObject;
        session->setProperty("quality",static_cast<int>(c.quality));
        session->setProperty("jitter",c.jitterMs);
        if(!followsDesktop()) {
            session->setProperty("role",static_cast<int>(c.role));session->setProperty("connected",connectionRequested.load());
            session->setProperty("code",juce::String(c.code));session->setProperty("host",juce::String(c.host));
            session->setProperty("port",c.port);session->setProperty("participant",participantToken());
        }
        if(!followsDesktop())for(const auto* id:{"sendMonitorDb","listenMonitorDb"})session->setProperty(id,parameters.getRawParameterValue(id)->load());
        const juce::var value(session);
        sharestream::AccountStore::update([&](juce::DynamicObject& store){
            if(followsDesktop()) {
                const auto selected=store.getProperty("musicRoom");
                if(desktopParticipant.isEmpty() || store.getProperty("active").toString()!=desktopAccount ||
                   selected["participant"].toString()!=desktopParticipant || selected["code"].toString()!=juce::String(c.code))return;
            } else if(!selectRoom && store.getProperty("room").isObject() && store.getProperty("room")["code"].toString()!=juce::String(c.code))return;
            auto transports=store.getProperty("transports").clone();if(!transports.isObject())transports=juce::var(new juce::DynamicObject);
            const auto active=store.getProperty("active").toString();const auto key=active.isEmpty()?juce::String("guest"):active;
            auto own=transports[juce::Identifier(key)].clone();if(!own.isObject())own=juce::var(new juce::DynamicObject);
            own.getDynamicObject()->setProperty(followsDesktop()?"plugin":"receiver",value);transports.getDynamicObject()->setProperty(key,own);store.setProperty("transports",transports);
            if(selectRoom && !followsDesktop()) {auto room=value.clone();room.getDynamicObject()->setProperty("accountId",store.getProperty("active"));store.setProperty("room",room);}
        });
    } catch(const juce::String&) { /* Never fail an audio lifecycle callback because preferences could not be saved. */ }
}
juce::String ShareStreamProcessor::desktopUserName() const {std::lock_guard lock(lifecycle);return desktopName;}
juce::String ShareStreamProcessor::desktopRoomName() const {std::lock_guard lock(lifecycle);return roomName;}
void ShareStreamProcessor::syncDesktopRoute(bool restorePreferences) {
    std::lock_guard lock(lifecycle);
    juce::var store;
    try { store=sharestream::AccountStore::read(); } catch(const juce::String&) {}
    const auto active=store["active"].toString();
    juce::var user;
    if(auto* accounts=store["accounts"].getArray())for(const auto& entry:*accounts) {
        if(entry["user"]["id"].toString()==active && entry["token"].toString().isNotEmpty()){user=entry["user"];break;}
    }
    const auto room=store["musicRoom"];
    const auto participant=room["participant"].toString(),host=room["host"].toString();
    const int port=room["port"];
    desktopLive.store(sharestream::AccountStore::desktopRunning());
    const bool bound=desktopLive.load() && user.isObject() && active.isNotEmpty() && room["accountId"].toString()==active &&
        sharestream::parseRoom(room["code"].toString().toStdString()) && participant.length()==32 &&
        participant.containsOnly("0123456789abcdef") && host.isNotEmpty() && port>0 && port<=65535;
    auto next=configuration();
    const auto code=bound?room["code"].toString().toStdString():std::string();
    const bool sameAccount=desktopAccount==active && user.isObject();
    desktopName=user["name"].toString().isNotEmpty()?user["name"].toString():user["username"].toString();
    roomName=bound?room["roomName"].toString():juce::String();
    if(bound && roomName.isEmpty())roomName="Selected room";
    const bool routeChanged=next.code!=code || (bound && (!sameAccount || desktopParticipant!=participant ||
        next.host!=host.toStdString() || next.port!=port));
    if(routeChanged) { engine.disconnect(); presencePeak.store(0); }
    desktopAccount=user.isObject()?active:juce::String();
    desktopParticipant=bound?participant:juce::String();
    next.code=code;next.host=bound?host.toStdString():sharestream::defaultRelayHost;
    next.port=bound?port:sharestream::defaultPort;next.role=sharestream::Role::send;
    if(restorePreferences && user.isObject()) {
        const auto last=store["transports"][juce::Identifier(active)]["plugin"];
        next.jitterMs=juce::jlimit(5,100,static_cast<int>(last.getProperty("jitter",40)));
        const int quality=last["quality"];if(sharestream::validQuality(quality))next.quality=static_cast<sharestream::AudioQuality>(quality);
    }
    if(routeChanged || restorePreferences) {std::lock_guard configLock(configMutex);config=next;}
    const auto last=lastDawAudio.load();
    // A DAW can skip callbacks for a silent track. Keep the sender ID across the pause.
    const bool shouldSend=bound && prepared.load() && !isNonRealtime() && !isSuspended() && last>0;
    if(shouldSend && !engine.isRunning()) {
        if(engine.connect(next))presence.activate();
    } else if(!shouldSend && engine.isRunning())engine.disconnect();
}
void ShareStreamProcessor::timerCallback() {
    const auto state=directory.state();const auto room=state.sharedRoom;
    if(room["accountId"].toString().isNotEmpty() && room["accountId"]!=state.user["id"])return;
    if(!room.isObject() || !sharestream::parseRoom(room["code"].toString().toStdString()))return;
    auto c=configuration();
    if(c.code==room["code"].toString().toStdString() && c.host==room["host"].toString().toStdString() && c.port==static_cast<int>(room["port"]))return;
    // A selection made in this instance can be newer than the directory worker's snapshot.
    try {
        const auto latest = sharestream::AccountStore::read();
        const auto selected = latest["room"];
        if (latest["active"].toString() != state.user["id"].toString()
            || selected["code"] != room["code"] || selected["host"] != room["host"]
            || selected["port"] != room["port"] || selected["accountId"] != room["accountId"]) return;
    } catch (const juce::String&) { return; }
    const bool resume=connectionRequested.load();engine.disconnect();
    restoring=true;c.code=room["code"].toString().toStdString();c.host=room["host"].toString().toStdString();c.port=static_cast<int>(room["port"]);setConfiguration(c);restoring=false;
    if(resume)start();else saveSession();
}
bool ShareStreamProcessor::openChat(const juce::String& panel) {
    if(!followsDesktop()) {
        const auto c=configuration();if(!sharestream::parseRoom(c.code))return false;
        try {
            auto* room=new juce::DynamicObject;
            room->setProperty("code",juce::String(c.code));room->setProperty("host",juce::String(c.host));room->setProperty("port",c.port);
            room->setProperty("participant",participantToken());room->setProperty("panel",panel);
            sharestream::AccountStore::openRoom(juce::var(room),true);
        } catch(const juce::String&) {return false;}
    }
    const auto override=juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_CHAT_APP",{});
    const std::array<juce::File,4> candidates {{override.isNotEmpty()?juce::File(override):juce::File(),
        juce::File::getSpecialLocation(juce::File::userHomeDirectory).getChildFile("Applications/Share Stream Chat.app"),
        juce::File("/Applications/Share Stream Chat.app"),
        juce::File::getSpecialLocation(juce::File::currentApplicationFile).getSiblingFile("Share Stream Chat.app")}};
    for(const auto& candidate:candidates)if(candidate.exists() && candidate.startAsProcess())return true;
    return false;
}
sharestream::Statistics ShareStreamProcessor::statistics() const {
    auto stats=engine.statistics();
    stats.waitingForAudio=connectionRequested.load() && !stats.running;
    stats.running=stats.running || stats.waitingForAudio;
    if(followsDesktop() && stats.running)
        stats.waitingForAudio=juce::Time::getMillisecondCounterHiRes()*1000-lastDawAudio.load()>activeWindowUs.load();
    return stats;
}
std::array<float,2> ShareStreamProcessor::monitorPeaks() const {
    const auto last=meterTime.load(std::memory_order_acquire);
    if(!last || juce::Time::getMillisecondCounterHiRes()*1000-last>250000)return {0,0};
    return {monitorPeak[0].load(std::memory_order_relaxed),monitorPeak[1].load(std::memory_order_relaxed)};
}
juce::String ShareStreamProcessor::participantId() const { return sharestream::ParticipantPresence::identity(participantToken()); }

juce::String ShareStreamProcessor::participantToken() const {
    if(followsDesktop()){std::lock_guard lock(lifecycle);return desktopParticipant;}
    const auto code=configuration().code;const auto saved=directory.participant(code);
    if(saved.isNotEmpty())return saved;
    const auto state=directory.state();const auto shared=state.sharedRoom;
    const auto token=shared["participant"].toString();
    if(shared["code"].toString()==juce::String(code) && token.length()==32 && token.containsOnly("0123456789abcdef")
        && (shared["accountId"].toString().isEmpty() || shared["accountId"]==state.user["id"]))return token;
    return sharestream::ParticipantPresence::localToken(code);
}
sharestream::ParticipantPresence::State ShareStreamProcessor::participants() const {
    auto result=presence.state();
    const juce::String label="ShareStream-call-room-v1:"+juce::String(configuration().code);
    if(result.room!=juce::SHA256(label.toRawUTF8(),label.getNumBytesAsUTF8()).toHexString())return {};
    return result;
}
juce::URL ShareStreamProcessor::collaborationURL() {
    const auto c=configuration();
    const auto invite=sharestream::invitationLink({c.code,sharestream::RelayAddress{c.host,c.port}});
    if(invite.empty())return {};
    presence.activate();
    // The invitation is already encoded. Parsing it as a JUCE URL would escape
    // the entire fragment on launch, including the '=' and '&' separators.
    return juce::URL::createWithoutParsing(juce::String(invite)+"&participant="+participantToken());
}

juce::URL ShareStreamProcessor::browserHandoffURL() const {
    const auto state=directory.state();
    if(state.browserTicket.isEmpty() || state.browserCode!=juce::String(configuration().code)
        || state.browserAccount!=state.user["id"].toString()
        || juce::Time::getMillisecondCounterHiRes()>=state.browserExpiresAt)return {};
    return juce::URL::createWithoutParsing("https://stream.whitesquirrel.digital/connect#handoff="+state.browserTicket);
}
juce::AudioProcessorEditor* ShareStreamProcessor::createEditor() { return new ShareStreamEditor(*this); }
void ShareStreamProcessor::getStateInformation(juce::MemoryBlock& data) {
    std::lock_guard lock(lifecycle);
    const auto c=configuration();
    juce::XmlElement state("ShareStream");
    state.setAttribute("version",2);
    if(!followsDesktop()) {
        state.setAttribute("server",c.host);state.setAttribute("port",c.port);
        state.setAttribute("room",c.code);
        state.setAttribute("connected",connectionRequested.load());
        state.setAttribute("role",static_cast<int>(c.role));state.setAttribute("jitter",c.jitterMs);
    }
    if(followsDesktop()) {
        state.setAttribute("streamGainDb",sendMonitorValue->load());
        state.setAttribute("jitter",c.jitterMs);
    }
    state.setAttribute("quality",static_cast<int>(c.quality));
    if(!followsDesktop())for(const auto* id:{"sendMonitorDb","listenMonitorDb"})state.setAttribute(id,parameters.getRawParameterValue(id)->load());
    copyXmlToBinary(state,data);
}
void ShareStreamProcessor::setStateInformation(const void* data,int size) {
    auto state=getXmlFromBinary(data,size);
    if(!state || !state->hasTagName("ShareStream")) return;
    std::lock_guard lock(lifecycle);
    if(followsDesktop()) {
        auto c=configuration();
        c.jitterMs=juce::jlimit(5,100,state->getIntAttribute("jitter",c.jitterMs));
        auto* gain=parameters.getParameter("streamGainDb");
        const auto db=static_cast<float>(state->getDoubleAttribute("streamGainDb",0));
        gain->setValueNotifyingHost(gain->convertTo0to1(std::isfinite(db)?juce::jlimit(-60.0f,6.0f,db):0.0f));
        const auto quality=state->getIntAttribute("quality",0);
        c.quality=sharestream::validQuality(quality)?static_cast<sharestream::AudioQuality>(quality):sharestream::AudioQuality::float32;
        setConfiguration(c);
        return;
    }
    restoring=true;const bool previousIntent=connectionRequested.load();stop();
    auto c=configuration();
    c.host=state->getStringAttribute("server",sharestream::defaultRelayHost).toStdString();
    c.port=juce::jlimit(1,65535,state->getIntAttribute("port",sharestream::defaultPort));
    const auto code=state->getStringAttribute("room").toStdString();
    if(sharestream::parseRoom(code))c.code=code;
    c.role=state->getIntAttribute("role",1)==2 ? sharestream::Role::receive : sharestream::Role::send;
    c.jitterMs=juce::jlimit(5,100,state->getIntAttribute("jitter",40));
    const auto quality=state->getIntAttribute("quality",0);
    c.quality=sharestream::validQuality(quality)?static_cast<sharestream::AudioQuality>(quality):sharestream::AudioQuality::float32;
    for(const auto* id:{"sendMonitorDb","listenMonitorDb"}) {
        auto* parameter=parameters.getParameter(id);
        auto db=static_cast<float>(state->getDoubleAttribute(id,0));
        if(!std::isfinite(db))db=0;
        parameter->setValueNotifyingHost(parameter->convertTo0to1(juce::jlimit(-60.0f,6.0f,db)));
    }
    setConfiguration(c);
    connectionRequested.store(state->hasAttribute("connected")?state->getBoolAttribute("connected"):previousIntent);
    restoring=false;
    // The user opted into restoring music/role. Capture in the chat remains off.
    saveSession(true);
    if(connectionRequested.load() && prepared.load()) {engine.connect(configuration());presence.activate();}
}
juce::AudioProcessor* JUCE_CALLTYPE createPluginFilter() { return new ShareStreamProcessor(); }
