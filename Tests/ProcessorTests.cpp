#include "PluginProcessor.h"
#include "PluginEditor.h"
#include "Invitation.h"
#include "DesktopRouteFixture.h"
#include <chrono>
#include <cmath>
#include <iostream>
#include <stdexcept>

using namespace sharestream;
static void check(bool okay,const char* message) {if(!okay)throw std::runtime_error(message);}
struct Relay {
    juce::ChildProcess process;
    int port=0;
    Relay() {
        {juce::DatagramSocket socket;check(socket.bindToPort(0,"127.0.0.1"),"reserve relay port");port=socket.getBoundPort();}
        check(process.start(juce::StringArray{SHARE_STREAM_PYTHON,SHARE_STREAM_RELAY_SOURCE,"--host","127.0.0.1","--port",juce::String(port)}),"start isolated relay");
        const auto room=parseRoom(newRoomCode());Id peer {};randomBytes(peer.data(),peer.size());
        auto hello=control({Kind::hello,Role::send,room->id,peer,0});
        bool ready=false;
        for(int attempt=0;attempt<80 && process.isRunning();++attempt) {
            juce::DatagramSocket probe;check(probe.bindToPort(0,"127.0.0.1"),"relay readiness probe socket");
            probe.write("127.0.0.1",port,hello.data(),static_cast<int>(hello.size()));
            if(probe.waitUntilReady(true,100)>0) {
                Control reply {};juce::String address;int sourcePort=0;
                const auto n=probe.read(reply.data(),static_cast<int>(reply.size()),false,address,sourcePort);
                auto header=n>0?readHeader(reply.data(),static_cast<size_t>(n)):std::nullopt;
                if(header && header->kind==Kind::cookie && header->peer==peer) {ready=true;break;}
            }
            juce::Thread::sleep(50); // ICMP errors can make readiness return immediately on Windows.
        }
        if(!ready) {process.kill();process.waitForProcessToFinish(2000);std::cerr<<process.readAllProcessOutput();}
        check(ready,"isolated relay answers a real UDP cookie probe before audio tests start");
    }
    ~Relay() {process.kill();}
};
static void receive(StreamEngine& sender,ShareStreamProcessor& receiver,double rate,int block,float gain=1) {
    for(int i=0;i<800 && (!sender.statistics().relay || !receiver.statistics().relay);++i)juce::Thread::sleep(10);
    if(!sender.statistics().relay || !receiver.statistics().relay)std::cerr<<"Handshake diagnostics: "<<sender.statistics().error<<" / "<<receiver.statistics().error<<'\n';
    check(sender.statistics().relay && receiver.statistics().relay,"both audio peers finish relay handshake");
    juce::AudioBuffer<float> tx(2,128),rx(2,block);juce::MidiBuffer midi;
    const auto start=std::chrono::steady_clock::now();
    int audible=0;
    for(int iteration=0;iteration<750;++iteration) {
        std::this_thread::sleep_until(start+std::chrono::microseconds(iteration*8000/3));
        for(int i=0;i<128;++i){tx.setSample(0,i,0.125f);tx.setSample(1,i,-0.25f);}
        sender.process(tx.getArrayOfWritePointers(),2,128);
        rx.clear();receiver.processBlock(rx,midi);
        if(iteration>375 && std::abs(rx.getSample(0,block-1)-.125f*gain)<.02f*gain
            && std::abs(rx.getSample(1,block-1)+.25f*gain)<.03f*gain)++audible;
    }
    if(audible<=250) {
        const auto txStats=sender.statistics(),rxStats=receiver.statistics();
        std::cerr<<"Audio diagnostics: audible="<<audible<<" sent="<<txStats.packets<<" received="<<rxStats.packets
                 <<" lost="<<rxStats.lost<<" underruns="<<rxStats.underruns<<" jitter="<<rxStats.jitterMs
                 <<" relay="<<rxStats.relay<<" direct="<<rxStats.direct<<" txError="<<txStats.error<<" rxError="<<rxStats.error<<'\n';
    }
    check(audible>250,"Listen must render received stereo audio with a silent/disabled host input");
    check(receiver.statistics().packets>100,"plugin receives authenticated packets");
    std::cout<<"PASS: Listen at "<<rate<<" Hz, "<<block<<" frames, "<<audible<<" audible steady blocks\n";
}
static void setGain(ShareStreamProcessor& processor,const char* id,float db) {
    auto* value=processor.parameters.getParameter(id);
    value->setValueNotifyingHost(value->convertTo0to1(db));
}
static juce::Component* control(juce::Component& parent,const juce::String& id) {
    if(parent.getComponentID()==id)return &parent;
    for(auto* child:parent.getChildren())if(auto* found=control(*child,id))return found;
    return nullptr;
}
static void monitorControls() {
    ShareStreamProcessor processor(ShareStreamProcessor::Routing::receiver);processor.prepareToPlay(48000,128);
    std::unique_ptr<juce::AudioProcessorEditor> editor(processor.createEditor());
    const auto originalSize=editor->getBounds();
    juce::TextButton* settings=nullptr;
    std::function<void(juce::Component&)> findSettings=[&](juce::Component& parent){for(auto* child:parent.getChildren()){if(auto* button=dynamic_cast<juce::TextButton*>(child);button && button->getButtonText()=="Settings")settings=button;findSettings(*child);}};
    findSettings(*editor);check(settings!=nullptr,"Settings action exists");settings->onClick();
    check(editor->getBounds()==originalSize,"opening native Settings never expands the editor");
    bool separate=false;
    for(int i=0;i<juce::TopLevelWindow::getNumTopLevelWindows();++i)if(auto* window=juce::TopLevelWindow::getTopLevelWindow(i);window->getName().contains("Settings") && window->isVisible())separate=true;
    check(separate,"native Settings opens a separate top-level window");
    auto* slider=dynamic_cast<juce::Slider*>(control(*editor,"local-monitor"));
    auto* send=dynamic_cast<juce::TextButton*>(control(*editor,"send-role"));
    auto* listen=dynamic_cast<juce::TextButton*>(control(*editor,"listen-role"));
    check(slider && send && listen,"native local-monitor and role controls exist");
    const auto fixture=juce::JSON::parse(juce::File(SHARE_STREAM_MONITOR_FIXTURES));
    check(fixture.isObject() && fixture["cases"].isArray(),"shared native/browser monitoring fixture loads");
    check(slider->getMinimum()==static_cast<double>(fixture["min"]) && slider->getMaximum()==static_cast<double>(fixture["max"])
        && std::abs(slider->getInterval()-static_cast<double>(fixture["step"]))<1e-6
        && std::abs(slider->getValue()-static_cast<double>(fixture["default"]))<1e-4,"native and browser use the same monitor range, step and unity default");
    juce::AudioBuffer<float> audio(2,128);juce::MidiBuffer midi;
    for(const auto& test:*fixture["cases"].getArray()) {
        slider->setValue(static_cast<double>(test["db"]),juce::sendNotificationSync);
        for(int block=0;block<20;++block) {
            for(int n=0;n<128;++n){audio.setSample(0,n,.125f);audio.setSample(1,n,-.25f);}
            processor.processBlock(audio,midi);
        }
        const auto expected=static_cast<float>(test["gain"]);
        check(std::abs(audio.getSample(0,127)-.125f*expected)<1e-6f && std::abs(audio.getSample(1,127)+.25f*expected)<1e-6f,"native fader changes actual stereo output samples, including mute and +6 dB");
        const auto peaks=processor.monitorPeaks();
        check(std::abs(peaks[0]-.125f*expected)<1e-6f && std::abs(peaks[1]-.25f*expected)<1e-6f,"native meter follows the actual post-fader stereo samples");
    }
    slider->setValue(-6,juce::sendNotificationSync);
    listen->onClick();check(std::abs(slider->getValue())<.001,"Listen has an independent unity default");
    slider->setValue(-20,juce::sendNotificationSync);
    send->onClick();check(std::abs(slider->getValue()+6)<.001,"Send restores its own fader value");
    listen->onClick();check(std::abs(slider->getValue()+20)<.001,"Listen restores its own fader value");
    const auto now=juce::Time::getCurrentTime();
    slider->mouseDoubleClick(juce::MouseEvent(juce::Desktop::getInstance().getMainMouseSource(),{},juce::ModifierKeys::leftButtonModifier,1,0,0,0,0,slider,slider,now,{},now,2,false));
    check(std::abs(processor.parameters.getRawParameterValue("listenMonitorDb")->load())<.001f
        && std::abs(processor.parameters.getRawParameterValue("sendMonitorDb")->load()+6)<.001f,"double-click resets only the selected monitor to 0 dB");
    std::cout<<"PASS: native monitor UI changes real samples at shared dB gains, stereo metering, independent roles and double-click unity\n";
}
static void monitorMeter() {
    ShareStreamProcessor processor(ShareStreamProcessor::Routing::receiver);processor.prepareToPlay(48000,128);
    check(processor.configuration().host==defaultRelayHost,"new processors connect through the relay domain");
    juce::XmlElement legacy("ShareStream");legacy.setAttribute("server","13.140.153.191");legacy.setAttribute("room",newRoomCode());
    juce::MemoryBlock legacyState;juce::AudioProcessor::copyXmlToBinary(legacy,legacyState);
    processor.setStateInformation(legacyState.getData(),static_cast<int>(legacyState.getSize()));
    check(processor.configuration().host==defaultRelayHost,"saved projects migrate the former built-in relay IP to the domain");
    auto custom=processor.configuration();custom.host="192.0.2.10";processor.setConfiguration(custom);
    check(processor.configuration().host==custom.host,"custom relay addresses are preserved");
    custom.host=defaultRelayHost;processor.setConfiguration(custom);
    juce::AudioBuffer<float> audio(2,128);juce::MidiBuffer midi;
    auto render=[&](float left,float right) {
        for(int block=0;block<20;++block) {
            for(int n=0;n<128;++n){audio.setSample(0,n,left);audio.setSample(1,n,right);}
            processor.processBlock(audio,midi);
        }
        return processor.monitorPeaks();
    };
    auto levels=render(.25f,-.5f);
    check(std::abs(levels[0]-.25f)<1e-6f && std::abs(levels[1]-.5f)<1e-6f,"real L/R meter channels remain independent at unity");
    setGain(processor,"sendMonitorDb",-6);levels=render(.25f,-.5f);
    const auto gain=juce::Decibels::decibelsToGain(-6.0f);
    check(std::abs(levels[0]-.25f*gain)<1e-6f && std::abs(levels[1]-.5f*gain)<1e-6f,"meter measures the post-gain local output");
    levels=render(0,0);
    check(levels[0]==0 && levels[1]==0 && std::abs(processor.parameters.getRawParameterValue("sendMonitorDb")->load()+6)<.001f,"silence clears signal bars without moving gain");
    render(.25f,-.5f);processor.releaseResources();levels=processor.monitorPeaks();
    check(levels[0]==0 && levels[1]==0,"stopped audio cannot leave stale meter telemetry");
    const auto id=processor.participantId();const auto browserURL=processor.collaborationURL();
    const auto privateLink=browserURL.toString(true);
    check(privateLink.contains("#room=") && privateLink.contains("&join=1&participant="),"the exact browser launch URL preserves fragment separators and auto-join intent");
    const auto invite=parseInvitation(privateLink.toStdString());
    check(invite.has_value() && privateLink.contains("&participant="),"Voice & screen binds this participant to the existing room");
    check(!juce::String(invitationLink(*invite)).contains("participant="),"shared invitations never copy the private participant binding");
    juce::MemoryBlock state;processor.getStateInformation(state);ShareStreamProcessor restored(ShareStreamProcessor::Routing::receiver);restored.setStateInformation(state.getData(),static_cast<int>(state.getSize()));
    check(restored.participantId()==id,"participant identity survives DAW session restoration");
    std::cout<<"PASS: relay domain/migration, real stereo post-monitor meter, silence, stopped audio and private browser/plugin identity\n";
}
static void monitoring(Relay& relay) {
    ShareStreamProcessor sender(ShareStreamProcessor::Routing::receiver);StreamEngine receiver;
    sender.prepareToPlay(48000,128);receiver.prepare(48000,128);
    Connection c;c.host="127.0.0.1";c.port=relay.port;c.code=newRoomCode();c.jitterMs=10;
    sender.setConfiguration(c);check(sender.start(),"connect processor sender for independent monitoring test");
    c.role=Role::receive;check(receiver.connect(c),"connect monitoring test receiver");
    for(int i=0;i<800 && (!sender.statistics().peer || !receiver.statistics().peer);++i)juce::Thread::sleep(10);
    check(sender.statistics().peer && receiver.statistics().peer,"both sides report partner presence");
    juce::AudioBuffer<float> tx(2,128),rx(2,128);juce::MidiBuffer midi;
    int localMuted=0,remoteAudible=0;
    auto start=std::chrono::steady_clock::now();
    for(int iteration=0;iteration<750;++iteration) {
        std::this_thread::sleep_until(start+std::chrono::microseconds(iteration*8000/3));
        if(iteration==375)setGain(sender,"sendMonitorDb",-60);
        for(int i=0;i<128;++i){tx.setSample(0,i,.125f);tx.setSample(1,i,-.25f);}
        sender.processBlock(tx,midi);rx.clear();receiver.process(rx.getArrayOfWritePointers(),2,128);
        if(iteration>450) {
            if(tx.getMagnitude(0,128)==0)++localMuted;
            if(rx.getMagnitude(0,0,128)>.1f && rx.getSample(1,127)<-.2f)++remoteAudible;
        }
    }
    check(localMuted>250 && remoteAudible>250,"muted Send monitoring leaves the authenticated remote stream at its original level");
    sender.stop();
    for(int i=0;i<800 && receiver.statistics().peer;++i)juce::Thread::sleep(10);
    check(!receiver.statistics().peer,"listener detects sender departure without disconnecting itself");
    receiver.disconnect();
    setGain(sender,"sendMonitorDb",-6);setGain(sender,"listenMonitorDb",-12);
    c=sender.configuration();c.quality=AudioQuality::pcm24;sender.setConfiguration(c);
    juce::MemoryBlock state;sender.getStateInformation(state);
    ShareStreamProcessor restored(ShareStreamProcessor::Routing::receiver);restored.setStateInformation(state.getData(),static_cast<int>(state.getSize()));
    check(std::abs(restored.parameters.getRawParameterValue("sendMonitorDb")->load()+6)<.01f
        && std::abs(restored.parameters.getRawParameterValue("listenMonitorDb")->load()+12)<.01f
        && restored.configuration().quality==AudioQuality::pcm24,"independent monitoring and stream quality persist in DAW state");
    restored.prepareToPlay(48000,128);
    for(int i=0;i<128;++i){tx.setSample(0,i,.125f);tx.setSample(1,i,-.25f);}
    restored.processBlock(tx,midi);
    check(std::abs(tx.getSample(0,127)-.125f*juce::Decibels::decibelsToGain(-6.0f))<1e-6f,"restored Send monitoring gain applies while disconnected");
    std::cout<<"PASS: independent local monitoring, mute, unity remote level, departure and persisted settings\n";
}
static void invitationActions(Relay& relay) {
    ShareStreamProcessor processor(ShareStreamProcessor::Routing::receiver);processor.prepareToPlay(48000,128);
    auto c=processor.configuration();c.host="127.0.0.1";c.port=relay.port;processor.setConfiguration(c);
    const auto previousClipboard=juce::SystemClipboard::getTextFromClipboard();
    struct RestoreClipboard {juce::String value;~RestoreClipboard(){juce::SystemClipboard::copyTextToClipboard(value);}} restore{previousClipboard};
    std::unique_ptr<juce::AudioProcessorEditor> editor(processor.createEditor());
    auto* native=dynamic_cast<ShareStreamEditor*>(editor.get());
    check(native!=nullptr,"native room editor exists");
    auto click=[&](const juce::String& id) {
        auto* button=dynamic_cast<juce::TextButton*>(control(*editor,id));
        check(button && button->isEnabled(),"public music action exists and is enabled");
        button->onClick();
    };
    native->performRoomAction(ShareStreamEditor::RoomAction::copyInvite);
    check(!processor.statistics().running,"sharing a room invitation never starts music");
    check(parseInvitation(juce::SystemClipboard::getTextFromClipboard().toStdString())->code==c.code,"copied invitation preserves the unified room token");
    click("music-connect");
    check(processor.statistics().running,"the explicit music action starts sending");
    check(!control(*editor,"listen-role")->isEnabled(),"a running sender cannot switch roles accidentally");
    native->performRoomAction(ShareStreamEditor::RoomAction::copyInvite);
    check(processor.statistics().running,"copying an invitation preserves an existing stream");
    click("music-connect");click("listen-role");
    check(!processor.statistics().running && processor.configuration().role==Role::receive && processor.configuration().code==c.code,"selecting Listen keeps the room and waits for explicit connection");
    click("music-connect");
    check(processor.statistics().running,"the explicit music action connects a listener");
    const auto secondRoom=newRoomCode();
    juce::SystemClipboard::copyTextToClipboard(invitationLink({secondRoom,RelayAddress{"127.0.0.1",relay.port}}));
    native->performRoomAction(ShareStreamEditor::RoomAction::pasteInvite);
    check(!processor.statistics().running && processor.configuration().code==secondRoom,"importing a different room stops old music without starting new music");
    click("music-connect");
    juce::SystemClipboard::copyTextToClipboard("invalid invite");native->performRoomAction(ShareStreamEditor::RoomAction::pasteInvite);
    check(processor.statistics().running && processor.configuration().code==secondRoom,"invalid paste does not stop a live session");
    processor.stop();
    std::cout<<"PASS: room sharing/import never starts music, explicit connection and role intent, malformed invite leaves session intact\n";
}
int main(int argc,char** argv) {
    try {
        juce::ScopedJuceInitialiser_GUI gui;
        {
            sharestream::Statistics stats;
            stats.running = true;
            check(sharestream::ParticipantPresence::musicStatus(stats, true) == "connecting", "handshake in progress");
            stats.relay = true;
            check(sharestream::ParticipantPresence::musicStatus(stats, true) == "waiting-for-listeners", "ready sender without listeners");
            stats.peer = true;
            check(sharestream::ParticipantPresence::musicStatus(stats, true) == "sending", "sender has a listener");
            stats.waitingForAudio = true;
            check(sharestream::ParticipantPresence::musicStatus(stats, true) == "waiting-for-audio", "DAW is idle");
        }
        if(argc==2 && std::string(argv[1])=="--resume-session") {
            Relay relay;
            Connection c;c.host="127.0.0.1";c.port=relay.port;c.code=newRoomCode();
            const auto account=signInTestAccount("Producer");
            const auto participant=publishTestRoom(c,account,"Mix A");
            ShareStreamProcessor plugin;
            plugin.prepareToPlay(48000,128);
            juce::AudioBuffer<float> audio(2,128);juce::MidiBuffer midi;
            auto process=[&](bool bypass) {
                for(int i=0;i<128;++i){audio.setSample(0,i,.125f);audio.setSample(1,i,-.25f);}
                if(bypass)plugin.processBlockBypassed(audio,midi);else plugin.processBlock(audio,midi);
                check(audio.getSample(0,127)==.125f && audio.getSample(1,127)==-.25f,"sender preserves local stereo");
            };
            auto advance=[&](auto predicate,bool feed,bool bypass=false) {
                for(int i=0;i<500 && !predicate();++i){
                    if(feed)process(bypass);
                    juce::Thread::sleep(5);juce::Timer::callPendingTimersSynchronously();
                }
                check(predicate(),"automatic sender reaches expected state");
            };
            process(false);check(!plugin.statistics().running,"persisted room cannot authorize a closed app");
            {
                std::unique_ptr<juce::AudioProcessorEditor> ui(plugin.createEditor());
                auto* volume=dynamic_cast<juce::Slider*>(control(*ui,"stream-volume"));
                check(volume && volume->isVisible(),"sender exposes stream volume");
                for(auto id:{"account-menu","room-picker","send-role","listen-role","music-connect","local-monitor"}){
                    auto* item=control(*ui,id);check(!item || !item->isVisible(),"sender has no manual transport or monitor controls");
                }
            }
            setGain(plugin,"streamGainDb",-6);
            for (int i=0;i<12;++i) process(false);
            check(std::abs(plugin.monitorPeaks()[0]-.125f*juce::Decibels::decibelsToGain(-6.0f))<.0001f,"stream gain affects the outgoing samples while local stereo passes through");
            setGain(plugin,"streamGainDb",-60);
            for (int i=0;i<12;++i) process(false);
            check(plugin.monitorPeaks()[1]==0,"sender mute silences the stream");
            desktopPulse();
            advance([&]{return plugin.statistics().relay;},true);
            check(plugin.participantToken()==participant && plugin.configuration().role==Role::send,"automatic sender uses app identity");
            juce::XmlElement legacy("ShareStream");legacy.setAttribute("server","invalid.test");legacy.setAttribute("room",newRoomCode());
            legacy.setAttribute("role",2);legacy.setAttribute("connected",false);legacy.setAttribute("sendMonitorDb",-60);
            juce::MemoryBlock state;juce::AudioProcessor::copyXmlToBinary(legacy,state);
            plugin.setStateInformation(state.getData(),static_cast<int>(state.getSize()));process(false);
            check(plugin.configuration().code==c.code && plugin.configuration().role==Role::send && plugin.statistics().running,"legacy projects cannot override automatic sending");
            {
                std::unique_ptr<juce::AudioProcessorEditor> ui(plugin.createEditor());
                juce::TextButton* settings=nullptr;
                for(auto* child:ui->getChildren())if(auto* button=dynamic_cast<juce::TextButton*>(child);button && button->getButtonText()=="Settings")settings=button;
                check(settings && settings->isVisible(),"Settings is visible on the DAW sender");
                settings->onClick();
                juce::ComboBox* buffer=nullptr;
                for(auto i=0;i<juce::TopLevelWindow::getNumTopLevelWindows();++i) {
                    auto* window=juce::TopLevelWindow::getTopLevelWindow(i);
                    if(window->isVisible() && window->getName().contains("Settings"))
                        buffer=dynamic_cast<juce::ComboBox*>(control(*window,"network-buffer"));
                }
                check(buffer && buffer->isShowing() && buffer->isEnabled(),"the active sender can change the buffer in Settings");
                buffer->setSelectedId(80,juce::sendNotificationSync);
                check(plugin.configuration().jitterMs==80,"Settings applies the selected buffer");
            }
            auto adjusted=plugin.configuration();
            setGain(plugin,"streamGainDb",-9);
            plugin.getStateInformation(state);
            adjusted.jitterMs=5;plugin.setConfiguration(adjusted);setGain(plugin,"streamGainDb",0);
            plugin.setStateInformation(state.getData(),static_cast<int>(state.getSize()));
            check(plugin.configuration().jitterMs==80 && std::abs(plugin.parameters.getRawParameterValue("streamGainDb")->load()+9)<.001f,"sender buffer and volume survive project recall");
            c.code=newRoomCode();const auto next=publishTestRoom(c,account,"Mix B");desktopPulse();
            advance([&]{return plugin.participantToken()==next && plugin.statistics().relay;},true);
            advance([&]{return !plugin.statistics().running;},true,true);
            advance([&]{return plugin.statistics().relay;},true);
            const auto stableId=plugin.statistics().peerId;
            desktopPulse();
            advance([&]{return plugin.statistics().waitingForAudio;},false);
            check(plugin.statistics().running && plugin.statistics().peerId==stableId,"a pause in DAW callbacks retains the sender and listener subscription");
            desktopPulse();advance([&]{return plugin.statistics().relay;},true);
            plugin.releaseResources();check(!plugin.statistics().running,"DAW deactivation stops transport");
            plugin.prepareToPlay(48000,128);advance([&]{return plugin.statistics().relay;},true);
            testDesktopLease().replaceWithText("0");
            advance([&]{return !plugin.statistics().running && !plugin.desktopOnline();},true);
            desktopPulse();advance([&]{return plugin.statistics().relay;},true);
            testDesktopLease().setLastModificationTime(juce::Time::getCurrentTime()-juce::RelativeTime::seconds(10));
            advance([&]{return !plugin.statistics().running && !plugin.desktopOnline();},true);
            desktopPulse();const auto other=signInTestAccount("Engineer");
            advance([&]{return !plugin.statistics().running && plugin.desktopUserName()=="Engineer";},true);
            publishTestRoom(c,other,"Mix B");advance([&]{return plugin.statistics().relay;},true);
            AccountStore::remove(other);advance([&]{return !plugin.statistics().running && plugin.participantToken().isEmpty();},true);
            std::cout<<"PASS: automatic DAW sender, desktop lifetime, routing, bypass, project recall and account changes\n";return 0;
        }
        if((argc==3 || argc==4) && std::string(argv[1])=="--watch-desktop-exit") {
            ShareStreamProcessor plugin;
            // The Electron fixture supplies a private loopback room for this probe.
            check(plugin.desktopOnline() && plugin.configuration().host=="127.0.0.1","live Chat publishes its selected loopback room");
            plugin.prepareToPlay(48000,128);
            juce::AudioBuffer<float> audio(2,128);juce::MidiBuffer midi;audio.clear();
            const juce::File ready(argv[2]);bool streamed=false;
            const int tone = argc==4 ? std::stoi(argv[3]) : 0;
            const auto start=std::chrono::steady_clock::now();
            for(int n=0;n<22500;++n) {
                if(tone) for(int i=0;i<128;++i) {
                    const auto phase=(n*128+i)*juce::MathConstants<double>::twoPi/48000.0;
                    audio.setSample(0,i,0.25f*std::sin(tone*phase));
                    audio.setSample(1,i,0.15f*std::sin((tone+500)*phase));
                }
                plugin.processBlock(audio,midi);
                if(!streamed && plugin.statistics().running) {
                    check(ready.replaceWithText("streaming"),"notify Electron test when DAW transmission starts");
                    streamed=true;
                }
                if(streamed && !plugin.desktopOnline() && !plugin.statistics().running)return 0;
                std::this_thread::sleep_until(start+std::chrono::microseconds((n+1)*128LL*1000000/48000));
            }
            throw std::runtime_error("DAW sender did not follow the lifetime of Chat");
        }
        if(argc==3 && std::string(argv[1])=="--watch-account") {
            ShareStreamProcessor plugin;
            RoomDirectory standalone;
            const auto deadline=juce::Time::getMillisecondCounterHiRes()+15000;
            while(juce::Time::getMillisecondCounterHiRes()<deadline &&
                  (plugin.desktopUserName()!=argv[2] || standalone.state().user["username"].toString()!=argv[2])) {
                juce::Thread::sleep(25);
                juce::Timer::callPendingTimersSynchronously();
            }
            check(plugin.desktopUserName()==argv[2] && standalone.state().user["username"].toString()==argv[2],"already-running native instances adopt a login from the desktop");
            std::cout<<"PASS: both native instances share the desktop login\n";return 0;
        }
        if(argc==2 && std::string(argv[1])=="--native-login") {
            std::string input;std::getline(std::cin,input);const auto body=juce::JSON::parse(input);
            RoomDirectory directory;directory.request("/api/accounts/login",body);
            const auto deadline=juce::Time::getMillisecondCounterHiRes()+15000;
            while(juce::Time::getMillisecondCounterHiRes()<deadline && directory.state().user["username"].toString()!=body["username"].toString())juce::Thread::sleep(25);
            check(directory.state().user["username"]==body["username"],"native login succeeds");
            std::cout<<"PASS: native login saved for the desktop\n";return 0;
        }
        if(argc==4 && std::string(argv[1])=="--directory-probe") {
            Relay roomRelay;
            auto body=[](std::initializer_list<std::pair<juce::String,juce::var>> fields){auto* object=new juce::DynamicObject;for(const auto& field:fields)object->setProperty(field.first,field.second);return juce::var(object);};
            const auto password=juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_TEST_PASSWORD",{});
            juce::String code;
            auto wait=[&](auto&& predicate){for(int i=0;i<240;++i){if(predicate())return;juce::Thread::sleep(50);}throw std::runtime_error("Directory probe timed out");};
            {
                RoomDirectory directory;
                directory.request("/api/accounts/login",body({{"username",juce::String(argv[2])},{"password",password}}));
                wait([&]{return !directory.state().busy && directory.state().user["username"].toString()==argv[2];});
                code=newRoomCode();
                directory.request("/api/rooms",body({{"code",code},{"name","Native room"},{"host","127.0.0.1"},{"port",roomRelay.port}}));
                wait([&]{return !directory.state().busy && directory.state().selected.isObject();});
                auto saved=directory.state().selected;const auto id=saved["id"].toString();
                check(saved["code"].toString()==code && static_cast<bool>(saved["owner"]),"native client creates a persistent room");
                const auto participant=directory.participant(code);check(participant.length()==32,"native room has an account-bound credential");
                directory.request("/api/rooms/"+id,body({{"name","Native renamed"}}),"PATCH");
                wait([&]{const auto state=directory.state();return !state.busy && state.rooms.isArray() && (*state.rooms.getArray())[0]["name"].toString()=="Native renamed";});
                directory.request("/api/rooms/"+id+"/invitations",body({{"username",juce::String(argv[3])}}));
                wait([&]{const auto state=directory.state();return !state.busy && state.notice.contains("Invitation sent");});
                directory.request("/api/accounts/login",body({{"username",juce::String(argv[3])},{"password",password}}));
                wait([&]{return !directory.state().busy && directory.state().user["username"].toString()==argv[3];});
                check(directory.state().rooms.size()==0 && directory.state().invitations.size()==1,"a native invitation requires recipient consent");
                directory.request("/api/invitations/"+directory.state().invitations[0]["id"].toString()+"/accept");
                wait([&]{return !directory.state().busy && directory.state().rooms.size()==1;});
                check(directory.participant(code).isNotEmpty() && directory.participant(code)!=participant,"different accounts have separate room identities");
                {
                    ShareStreamProcessor receiver(ShareStreamProcessor::Routing::receiver);
                    receiver.prepareToPlay(48000, 128);
                    wait([&]{ return receiver.directory.state().rooms.size() == 1; });
                    const auto member = receiver.directory.state().user["id"].toString();
                    std::unique_ptr<ShareStreamEditor> editor(static_cast<ShareStreamEditor*>(receiver.createEditor()));
                    const auto original = receiver.configuration();
                    editor->chooseSavedRoom(member, "not a member room", true);
                    editor->chooseSavedRoom("previous account", id, true);
                    check(!receiver.statistics().running && receiver.configuration().code == original.code, "stale or inaccessible room selections cannot start music");
                    editor->chooseSavedRoom(member, id, true);
                    wait([&]{ return receiver.statistics().relay; });
                    check(receiver.configuration().code == code.toStdString() && receiver.configuration().role == original.role, "room picker connects music in the member's chosen room and role");
                    check(AccountStore::read()["room"]["code"] == code, "selected receiver room is ready for Chat");
                    receiver.stop();
                }
                directory.select(1);
                wait([&]{return !directory.state().busy && directory.state().user["username"].toString()==argv[2];});
                check(directory.participant(code)==participant,"switching back restores the original room identity");
            }
            {
                ShareStreamProcessor processor(ShareStreamProcessor::Routing::receiver);
                wait([&]{return processor.directory.state().rooms.size()==1;});
                auto config=processor.configuration();config.code=code.toStdString();processor.setConfiguration(config);
                check(!processor.statistics().running,"restoring a saved account never starts streaming");
                std::unique_ptr<juce::AudioProcessorEditor> editor(processor.createEditor());
                auto image=editor->createComponentSnapshot(editor->getLocalBounds());
                const auto target=juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_TEST_SNAPSHOT",{});
                if(target.isNotEmpty()){juce::FileOutputStream output{juce::File(target)};check(output.openedOk(),"open directory preview");output.setPosition(0);output.truncate();check(juce::PNGImageFormat().writeImageToStream(image,output),"write directory preview");}
                const auto handoffTarget=juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_TEST_HANDOFF",{});
                if(handoffTarget.isNotEmpty()) {
                    const auto sequence=processor.directory.state().browserSequence;
                    check(processor.directory.requestBrowserHandoff(code,juce::String(config.host),config.port),"signed-in native client requests a browser handoff asynchronously");
                    wait([&]{return processor.directory.state().browserSequence>sequence;});
                    const auto url=processor.browserHandoffURL().toString(true);
                    check(url.contains("/connect#handoff=") && !url.contains("participant=") && !url.contains("room="),"signed-in browser launch contains only a one-use handoff");
                    const auto saved=processor.directory.state().rooms[0];
                    const auto evidence=body({{"url",url},{"roomId",saved["id"]},{"username",juce::String(argv[2])},{"participant",processor.directory.participant(code)}});
                    check(juce::File(handoffTarget).replaceWithText(juce::JSON::toString(evidence)),"write native-to-browser integration evidence");
                    const juce::File ack(juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_TEST_HANDOFF_ACK",{}));
                    wait([&]{return ack.existsAsFile();});
                    auto other=config;other.code=newRoomCode();processor.setConfiguration(other);
                    check(processor.browserHandoffURL().isEmpty(),"a handoff from another selected room cannot launch");
                    processor.setConfiguration(config);
                }
                const juce::String unsaved=newRoomCode();
                std::function<void(juce::Component*)> configure=[&](juce::Component* parent){
                    for(auto* child:parent->getChildren()){
                        if(auto* field=dynamic_cast<juce::TextEditor*>(child)){
                            if(field->getTitle()=="Relay server")field->setText("127.0.0.1");
                            if(field->getTitle()=="UDP port")field->setText("48190");
                            if(field->getTitle()=="Private room code")field->setText(unsaved);
                        }
                        configure(child);
                    }
                };
                configure(editor.get());
                auto* connect=dynamic_cast<juce::TextButton*>(control(*editor,"music-connect"));check(connect!=nullptr,"saved room exposes the explicit music action");connect->onClick();
                wait([&]{return !processor.directory.state().busy && processor.directory.state().rooms.size()==2;});
                check(processor.directory.participant(unsaved).isNotEmpty(),"native Create/Connect action saves a previously unknown room for the signed-in account");
                processor.stop();
                juce::MemoryBlock projectState;processor.getStateInformation(projectState);
                const std::string xml(static_cast<const char*>(projectState.getData()),projectState.getSize());
                check(xml.find(password.toStdString())==std::string::npos && xml.find(processor.directory.participant(unsaved).toStdString())==std::string::npos,"DAW state contains neither account password nor participant credential");
                processor.directory.request("/api/accounts/logout");
                wait([&]{return !processor.directory.state().busy && !processor.directory.state().user.isObject();});
                check(processor.directory.state().accounts.size()==1,"sign out forgets just the selected account");
                check(processor.browserHandoffURL().isEmpty(),"logging out prevents launching an old account handoff");
            }
            check(!juce::File(juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_ACCOUNT_FILE",{})).loadFileAsString().contains(password),"native settings never contain the password");
            std::cout<<"PASS: native login, room creation, rename, invitations, account switching, restore and logout\n";return 0;
        }
        if(argc==4 && std::string(argv[1])=="--presence-probe") {
            const juce::String roomLabel="ShareStream-call-room-v1:"+juce::String(argv[2]);
            auto* value=new juce::DynamicObject;
            value->setProperty("room",juce::SHA256(roomLabel.toRawUTF8(),roomLabel.getNumBytesAsUTF8()).toHexString());
            value->setProperty("token",juce::String(argv[3]));value->setProperty("source","plugin");
            value->setProperty("connected",true);value->setProperty("music","sending");
            const juce::var body(value);
            ParticipantPresence presence([body]{return body.clone();});presence.activate();
            for(int attempt=0;attempt<100 && !presence.state().available;++attempt)juce::Thread::sleep(50);
            const auto state=presence.state();check(state.available && state.participants.size()==1,"native HTTP presence reaches the real web service");
            const auto& participant=state.participants[0];
            check(participant.id==ParticipantPresence::identity(argv[3]) && participant.browser && participant.music=="sending" && participant.mic,
                "native and browser registrations merge by credential-derived participant ID");
            std::cout<<"PASS: native HTTPS/HTTP client, shared room hash, browser/plugin identity and live roster\n";return 0;
        }
        if(argc==3 && std::string(argv[1])=="--snapshot") {
            ShareStreamProcessor preview;
            std::unique_ptr<juce::AudioProcessorEditor> editor(preview.createEditor());
            auto image=editor->createComponentSnapshot(editor->getLocalBounds());
            juce::FileOutputStream output{juce::File(argv[2])};
            check(output.openedOk(),"open editor preview image");
            output.setPosition(0);output.truncate();
            check(juce::PNGImageFormat().writeImageToStream(image,output),"write editor preview image");
            return 0;
        }
        monitorMeter();
        monitorControls();
        Relay relay;
        {
            ScopedDesktopStore tempStore;
            Connection c;c.host="127.0.0.1";c.port=relay.port;c.code=newRoomCode();c.jitterMs=10;
            ShareStreamProcessor processor(ShareStreamProcessor::Routing::receiver);
            check(std::isinf(processor.getTailLengthSeconds()),"network source must not advertise a zero tail");
            auto layout=processor.getBusesLayout();
            layout.inputBuses.set(0,juce::AudioChannelSet::disabled());
            check(processor.setBusesLayout(layout),"output-only Listen layout");
            processor.prepareToPlay(48000,128);
            StreamEngine sender;sender.prepare(48000,128);
            check(sender.connect(c),"connect synthetic sender");
            c.role=Role::receive;processor.setConfiguration(c);check(processor.start(),"connect plugin Listen");
            receive(sender,processor,48000,128);
            const auto before=processor.statistics().packets;
            processor.prepareToPlay(48000,128);
            check(processor.statistics().packets>=before,"identical prepare preserves live session");
            processor.releaseResources();
            check(processor.statistics().waitingForAudio,"host release retains user connection intent");
            processor.prepareToPlay(48000,128);receive(sender,processor,48000,128);
            processor.prepareToPlay(96000,256);receive(sender,processor,96000,256);
            setGain(processor,"listenMonitorDb",-6);
            receive(sender,processor,96000,256,juce::Decibels::decibelsToGain(-6.0f));
            processor.stop();processor.releaseResources();processor.prepareToPlay(48000,128);
            check(!processor.statistics().running,"explicit Disconnect never auto-reconnects");
            juce::MemoryBlock saved;processor.getStateInformation(saved);
            check(processor.start(),"reconnect before restore");
            processor.setStateInformation(saved.getData(),static_cast<int>(saved.getSize()));
            processor.prepareToPlay(48000,128);
            check(!processor.statistics().running,"a saved Disconnect remains disconnected after restore");
            check(processor.start(),"start before saving connected state");
            processor.getStateInformation(saved);
            ShareStreamProcessor resumed(ShareStreamProcessor::Routing::receiver);
            resumed.setStateInformation(saved.getData(),static_cast<int>(saved.getSize()));
            resumed.prepareToPlay(48000,128);
            receive(sender,resumed,48000,128,juce::Decibels::decibelsToGain(-6.0f));
            resumed.stop();
            resumed.setStateInformation(saved.getData(),static_cast<int>(saved.getSize()));
            receive(sender,resumed,48000,128,juce::Decibels::decibelsToGain(-6.0f));
            resumed.stop();processor.stop();
            sender.disconnect();
        }
        monitoring(relay);
        invitationActions(relay);
        if(argc==3) {
            juce::ChildProcess host;
            check(host.start(juce::StringArray{argv[1],argv[2],"--network",juce::String(relay.port)}),"start actual VST3 host probe");
            check(host.waitForProcessToFinish(30000),"VST3 host probe finishes");
            std::cout<<host.readAllProcessOutput();check(host.getExitCode()==0,"actual DAW insert streams audio automatically");
        }
        std::cout<<"PASS: processor layouts, connection lifecycle, sample-rate change, disconnect and restore\n";
    } catch(const std::exception& error) {std::cerr<<"FAIL: "<<error.what()<<'\n';return 1;}
}
