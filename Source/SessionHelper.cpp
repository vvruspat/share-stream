#include "AccountStore.h"
#include "Invitation.h"
#include "DesktopMusic.h"
#include "Updater.h"
#include <iostream>

int main(int argc,char** argv) {
    using sharestream::AccountStore;
    try {
        if(argc==2 && juce::String(argv[1])=="--listen")
            return sharestream::receiveDesktopMusic(std::cin,std::cout);
        if(argc==2 && juce::String(argv[1])=="--paths") {
            auto* paths=new juce::DynamicObject;paths->setProperty("accounts",AccountStore::file().getFullPathName());
            std::cout<<juce::JSON::toString(juce::var(paths),true)<<std::endl;return 0;
        }
        std::string input;std::getline(std::cin,input);
        if(input.size()>65536)throw juce::String("Request too large.");
        const auto request=juce::JSON::parse(input);const auto operation=request["operation"].toString();
        if (operation == "checkUpdate" || operation == "startupUpdate" || operation == "installUpdate") {
            sharestream::Updater updater(SHARE_STREAM_VERSION, operation == "startupUpdate");
            if (operation != "startupUpdate") updater.check();
            auto status = updater.waitForCheck();
            bool launched = false;
            if (operation == "installUpdate" && status.available && status.text == request["expected"].toString()) {
                updater.check(true);
                status = updater.waitForCheck();
                if (status.ready) launched = updater.launch(true);
                if (status.ready && !launched) status.text = "Could not launch Setup. Try again.";
            }
            juce::DynamicObject::Ptr result = new juce::DynamicObject;
            result->setProperty("available", status.available);
            result->setProperty("message", status.text);
            result->setProperty("launched", launched);
            std::cout << juce::JSON::toString(juce::var(result.get()), true) << std::endl;
            return 0;
        }
        juce::var state;
        if(operation=="put")state=AccountStore::put(request["user"],request["token"].toString());
        else if(operation=="remove")state=AccountStore::remove(request["id"].toString(),request["token"].toString());
        else if(operation=="select")state=AccountStore::select(request["id"].toString());
        else if(operation=="room" || operation=="launch")state=AccountStore::openRoom(request["room"],operation=="launch");
        else if(operation=="selectRoom")state=AccountStore::openRoom(request["room"],false,true);
        else if(operation=="clearRoom")state=AccountStore::update([&](juce::DynamicObject& store){
            if(store.getProperty("active")!=request["accountId"])throw juce::String("The active account changed.");
            if(store.getProperty("room")["accountId"]==request["accountId"])store.removeProperty("room");
            if(store.getProperty("launch")["accountId"]==request["accountId"])store.removeProperty("launch");
            store.setProperty("musicRoom",juce::var());
        });
        else if(operation=="read")state=AccountStore::read();
        else throw juce::String("Invalid account operation.");
        std::cout<<juce::JSON::toString(AccountStore::summary(state),true)<<std::endl;return 0;
    } catch(const juce::String& error) {
        auto* result=new juce::DynamicObject;result->setProperty("error",error);
        std::cout<<juce::JSON::toString(juce::var(result),true)<<std::endl;return 1;
    }
}
