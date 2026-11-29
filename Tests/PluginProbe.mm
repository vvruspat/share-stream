#include <juce_audio_processors/juce_audio_processors.h>
#include <iostream>
#include <cmath>
#include <chrono>
#include "StreamEngine.h"
#include "ProbeEnvironment.h"
#include "DesktopRouteFixture.h"
#import <Cocoa/Cocoa.h>

static bool verify(juce::AudioPluginInstance& plugin,int blockSize,double rate,bool listen) {
    plugin.setPlayConfigDetails(2,2,rate,blockSize);plugin.prepareToPlay(rate,blockSize);
    juce::AudioBuffer<float> buffer(2,blockSize);juce::MidiBuffer midi;
    for(int iteration=0;iteration<20;++iteration) {
        for(int ch=0;ch<2;++ch)for(int i=0;i<blockSize;++i)buffer.setSample(ch,i,ch==0?0.125f:-0.25f);
        plugin.processBlock(buffer,midi);
        for(int ch=0;ch<2;++ch)for(int i=0;i<blockSize;++i)
            if(buffer.getSample(ch,i)!=(listen?0.0f:(ch==0?0.125f:-0.25f)))return false;
    }
    plugin.releaseResources();return true;
}
struct ProcessorState {
    juce::MemoryBlock state,componentData;
    std::unique_ptr<juce::XmlElement> wrapper,config;
    NSMutableDictionary* properties=nil;
    explicit ProcessorState(juce::AudioPluginInstance& plugin) {
        plugin.getStateInformation(state);
        wrapper=juce::AudioProcessor::getXmlFromBinary(state.getData(),static_cast<int>(state.getSize()));
        if(wrapper) {
            auto* component=wrapper->getChildByName("IComponent");
            if(!component || !componentData.fromBase64Encoding(component->getAllSubText()))return;
        } else {
            auto* data=[NSData dataWithBytes:state.getData() length:state.getSize()];
            properties=[NSPropertyListSerialization propertyListWithData:data options:NSPropertyListMutableContainers format:nil error:nil];
            if(![properties isKindOfClass:[NSMutableDictionary class]])return;
            auto* component=properties[@"jucePluginState"];
            if(![component isKindOfClass:[NSData class]])return;
            componentData=juce::MemoryBlock([component bytes],[component length]);
        }
        config=juce::AudioProcessor::getXmlFromBinary(componentData.getData(),static_cast<int>(componentData.getSize()));
    }
    bool apply(juce::AudioPluginInstance& plugin) {
        if(!config)return false;
        juce::AudioProcessor::copyXmlToBinary(*config,componentData);
        if(wrapper) {
            auto* component=wrapper->getChildByName("IComponent");component->deleteAllChildElements();component->addTextElement(componentData.toBase64Encoding());juce::AudioProcessor::copyXmlToBinary(*wrapper,state);
        } else {
            properties[@"jucePluginState"]=[NSData dataWithBytes:componentData.getData() length:componentData.getSize()];
            auto* data=[NSPropertyListSerialization dataWithPropertyList:properties format:NSPropertyListBinaryFormat_v1_0 options:0 error:nil];
            if(!data)return false;
            state=juce::MemoryBlock([data bytes],[data length]);
        }
        plugin.setStateInformation(state.getData(),static_cast<int>(state.getSize()));return true;
    }
};
static bool network(juce::AudioPluginInstance& plugin,int port) {
    ProcessorState state(plugin);if(!state.config)return false;
    sharestream::Connection c;c.host="127.0.0.1";c.port=port;c.code=sharestream::newRoomCode();c.jitterMs=10;
    publishTestRoom(c,signInTestAccount("Probe"),"Probe room");
    desktopPulse();
    state.config->setAttribute("role",2);
    state.config->setAttribute("sendMonitorDb",-60);
    if(!state.apply(plugin))return false;
    plugin.setPlayConfigDetails(2,2,48000,128);plugin.prepareToPlay(48000,128);
    sharestream::StreamEngine receiver;receiver.prepare(48000,128);c.role=sharestream::Role::receive;
    if(!receiver.connect(c))return false;
    juce::AudioBuffer<float> tx(2,128),rx(2,128);juce::MidiBuffer midi;
    int audible=0;
    const auto start=std::chrono::steady_clock::now();
    for(int i=0;i<1400;++i) {
        std::this_thread::sleep_until(start+std::chrono::microseconds(i*8000/3));
        if(i%250==0)desktopPulse();
        for(int n=0;n<128;++n){tx.setSample(0,n,.125f);tx.setSample(1,n,-.25f);}
        plugin.processBlock(tx,midi);
        if(tx.getSample(0,127)!=.125f || tx.getSample(1,127)!=-.25f)return false;
        rx.clear();receiver.process(rx.getArrayOfWritePointers(),2,128);
        if(i>650 && rx.getSample(0,127)>.1f && rx.getSample(1,127)<-.2f)++audible;
        CFRunLoopRunInMode(kCFRunLoopDefaultMode,0.0001,false);
    }
    receiver.disconnect();plugin.releaseResources();
    if(audible<520){std::cerr<<"Too few automatically streamed stereo blocks: "<<audible<<"\n";return false;}
    std::cout<<"PASS: actual plug-in sends DAW stereo to the desktop room with the editor closed\n";
    return true;
}
static int run(int argc,char** argv) {
    if(argc!=2 && argc!=4) {std::cerr<<"Usage: plugin_probe /absolute/path/Share Stream.vst3\n";return 2;}
    if(!isolateProbeFromSavedSessions()){std::cerr<<"Could not isolate plug-in probe preferences\n";return 1;}
    juce::ScopedJuceInitialiser_GUI gui;
    std::optional<ScopedDesktopStore> store;
    if(argc==4)store.emplace();
    std::unique_ptr<juce::AudioPluginFormat> format;
    if(juce::String(argv[1]).endsWithIgnoreCase(".component"))format=std::make_unique<juce::AudioUnitPluginFormat>();
    else format=std::make_unique<juce::VST3PluginFormat>();
    juce::OwnedArray<juce::PluginDescription> descriptions;
    format->findAllTypesForFile(descriptions,argv[1]);
    if(descriptions.isEmpty()){std::cerr<<"VST3 scan failed\n";return 1;}
    juce::String error;auto plugin=format->createInstanceFromDescription(*descriptions[0],48000,128,error);
    if(!plugin){std::cerr<<error<<'\n';return 1;}
    if(plugin->getTailLengthSeconds()!=0){std::cerr<<"Send-only insert must have zero tail\n";return 1;}
    for(auto rate:{44100.0,48000.0,96000.0})for(auto block:{64,137,512})
        if(!verify(*plugin,block,rate,false)){std::cerr<<"Send passthrough failed\n";return 1;}
    ProcessorState state(*plugin);
    if(!state.config){std::cerr<<"Processor state export failed\n";return 1;}
    state.config->setAttribute("role",2);
    if(!state.apply(*plugin))return 1;
    if(!verify(*plugin,128,48000,false)){std::cerr<<"Old Listen projects must pass DAW audio through\n";return 1;}
    ProcessorState restored(*plugin);
    if(!restored.config || restored.config->hasAttribute("role")){std::cerr<<"State restore failed\n";return 1;}
    if(argc==4 && !network(*plugin,std::stoi(argv[3])))return 1;
    std::cout<<"PASS: plugin factory, instantiation, 9 audio configurations, transparent Send, legacy Listen project migration\n";
    return 0;
}

int main(int argc,char** argv) {@autoreleasepool{return run(argc,argv);}}
