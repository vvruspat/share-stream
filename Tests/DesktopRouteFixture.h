#pragma once
#include "AccountStore.h"
#include "StreamEngine.h"
#include <stdexcept>
#if JUCE_WINDOWS
 #include <process.h>
#else
 #include <unistd.h>
#endif

inline juce::File testDesktopLease() {
    const auto f=sharestream::AccountStore::file();
    return f.getSiblingFile(f.getFileName()+".desktop");
}
inline void desktopPulse() {
#if JUCE_WINDOWS
    const auto pid=::_getpid();
#else
    const auto pid=::getpid();
#endif
    if(!testDesktopLease().replaceWithText(juce::String(pid)))throw std::runtime_error("Could not announce test desktop");
}


class ScopedDesktopStore {
public:
    ScopedDesktopStore() {
        if(!set(file.getChildFile("accounts.json").getFullPathName()))
            throw std::runtime_error("Could not isolate the desktop account fixture");
    }
    ~ScopedDesktopStore() {
        set(previous);
        file.deleteRecursively();
    }
private:
    static bool set(const juce::String& path) {
#if JUCE_WINDOWS
        return ::_putenv_s("SHARE_STREAM_ACCOUNT_FILE",path.toRawUTF8())==0;
#else
        return path.isEmpty()?::unsetenv("SHARE_STREAM_ACCOUNT_FILE")==0
                             : ::setenv("SHARE_STREAM_ACCOUNT_FILE",path.toRawUTF8(),1)==0;
#endif
    }
    juce::String previous=juce::SystemStats::getEnvironmentVariable("SHARE_STREAM_ACCOUNT_FILE",{});
    juce::File file=juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("share-stream-test-"+juce::Uuid().toString());
};

inline juce::String signInTestAccount(const juce::String& name) {
    const juce::String id=sharestream::newRoomCode();
    auto user=juce::var(new juce::DynamicObject);
    user.getDynamicObject()->setProperty("id",id);
    user.getDynamicObject()->setProperty("name",name);
    sharestream::AccountStore::put(user,juce::String::repeatedString("a",64));
    return id;
}
inline juce::String publishTestRoom(const sharestream::Connection& c,const juce::String& account,const juce::String& name) {
    auto room=juce::var(new juce::DynamicObject);
    auto* fields=room.getDynamicObject();
    const juce::String participant=sharestream::newRoomCode();
    fields->setProperty("accountId",account);fields->setProperty("roomName",name);fields->setProperty("participant",participant);
    fields->setProperty("code",juce::String(c.code));fields->setProperty("host",juce::String(c.host));fields->setProperty("port",c.port);
    sharestream::AccountStore::openRoom(room,false,true);
    return participant;
}
