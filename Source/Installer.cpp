#include <juce_gui_extra/juce_gui_extra.h>
#include "MacInstallation.h"
#include "UpdateContract.h"

namespace {
juce::File payloadArchive() {
    return juce::File::getSpecialLocation(juce::File::currentApplicationFile).getChildFile("Contents/Resources/payload.zip");
}
class Setup final : public juce::Component,private juce::Thread,private juce::Timer {
public:
    explicit Setup(bool update,bool reopen):Thread("Share Stream installer"),reopenChat(update && reopen) {
        setSize(580,360);
        title.setText("Share Stream",juce::dontSendNotification);title.setFont(juce::Font(juce::FontOptions(34).withStyle("Bold")));
        details.setText("Install " SHARE_STREAM_VERSION "\n\nShare Stream Chat and the DAW plug-in (VST3 + Audio Unit)\nRequires macOS 13 or later.\nFor this user. No administrator password needed.\n\nSave your session. Restart the DAW and apps after installation.",juce::dontSendNotification);
        details.setColour(juce::Label::textColourId,juce::Colour(0xffadb5c1));
        button.setButtonText("Install Share Stream");button.setColour(juce::TextButton::buttonColourId,juce::Colour(0xfff5b550));
        button.setColour(juce::TextButton::textColourOffId,juce::Colour(0xff171d25));
        button.onClick=[this]{if(done) {app().startAsProcess();juce::JUCEApplication::quit();}else begin();};
        for(auto* c:std::initializer_list<juce::Component*>{&title,&details,&button})addAndMakeVisible(c);
        if(update)juce::Timer::callAfterDelay(300,[safe=juce::Component::SafePointer<Setup>(this)]{if(safe)safe->begin();});
    }
    ~Setup() override {signalThreadShouldExit();waitForThreadToExit(-1);stopTimer();}
    void paint(juce::Graphics& g) override {g.fillAll(juce::Colour(0xff171d25));}
    void resized() override {title.setBounds(32,24,516,50);details.setBounds(32,85,516,190);button.setBounds(32,292,516,42);}
private:
    juce::File home=juce::File::getSpecialLocation(juce::File::userHomeDirectory);
    juce::File app() const {return home.getChildFile("Applications/Share Stream Chat.app");}
    void begin() {button.setEnabled(false);button.setButtonText("Installing...");startThread();startTimer(100);}
    void run() override {
        juce::InterProcessLock lock("audio.sharestream.install");
        if(!lock.enter(0)) {result=juce::Result::fail("Another installer is running. Try again shortly.");return;}
        const juce::ScopeGuard unlock([&]{lock.exit();});
        const auto temp=juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("share-stream-"+juce::Uuid().toString());
        const juce::ScopeGuard cleanup([&]{temp.deleteRecursively();});
        result=sharestream::updates::extractArchive(payloadArchive(),temp);
        if(result.failed())return;
        const auto backup=home.getChildFile("Library/Application Support/Share Stream/Previous installs/"+juce::Time::getCurrentTime().formatted("%Y%m%d-%H%M%S")+"-"+juce::Uuid().toString());
        result=sharestream::updates::installMacPayload(temp, home, backup, migrationNote);
    }
    void timerCallback() override {
        if(isThreadRunning())return;stopTimer();button.setEnabled(true);
        done=result.wasOk();
        details.setText(done?"Installed " SHARE_STREAM_VERSION ".\n\nOpen Share Stream Chat to join a room and listen to music.\nRestart your DAW to load the updated plug-in."+migrationNote:result.getErrorMessage(),juce::dontSendNotification);
        button.setButtonText(done?"Open Share Stream Chat":"Retry installation");
        if(done && reopenChat)juce::Timer::callAfterDelay(1000,[safe=juce::Component::SafePointer<Setup>(this)]{
            if(safe) {safe->app().startAsProcess();juce::JUCEApplication::quit();}
        });
    }
    juce::Label title,details;juce::TextButton button;
    juce::Result result=juce::Result::ok();bool done=false;
    bool reopenChat=false;
    juce::String migrationNote;
};
class Installer final:public juce::JUCEApplication {
public:
    const juce::String getApplicationName() override {return "Share Stream Setup";}
    const juce::String getApplicationVersion() override {return SHARE_STREAM_VERSION;}
    void initialise(const juce::String& args) override {
        if(args=="--verify-payload") {
            const auto temp=juce::File::getSpecialLocation(juce::File::tempDirectory).getChildFile("share-stream-verify-"+juce::Uuid().toString());
            const auto payload=temp.getChildFile("payload");
            auto result=sharestream::updates::extractArchive(payloadArchive(),payload);
            juce::String note;
            if(result.wasOk())result=sharestream::updates::installMacPayload(payload,temp.getChildFile("home"),temp.getChildFile("backup"),note);
            temp.deleteRecursively();setApplicationReturnValue(result.wasOk()?0:1);quit();return;
        }
        window=std::make_unique<Window>();window->setContentOwned(new Setup(args.contains("--update"),(args.contains("--reopen-chat") || args.contains("--reopen-receiver"))),true);
        window->centreWithSize(580,360);window->setVisible(true);
    }
    void shutdown() override {window.reset();}
private:
    class Window final:public juce::DocumentWindow {
    public:
        Window():DocumentWindow("Share Stream Setup",juce::Colour(0xff171d25),DocumentWindow::closeButton){setUsingNativeTitleBar(true);}
        void closeButtonPressed() override {juce::JUCEApplication::quit();}
    };
    std::unique_ptr<Window> window;
};
}
START_JUCE_APPLICATION(Installer)
