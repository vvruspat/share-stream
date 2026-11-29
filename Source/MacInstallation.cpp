#include "MacInstallation.h"
#include "InstallTransaction.h"

namespace sharestream::updates {
namespace {
juce::Result teamSignature(const juce::File& bundle, const juce::String& identifier = {}) {
    juce::ChildProcess process;
    // The staging filename is random, so require the expected team here; the
    // embedded payload and the installer itself are also signed and notarized.
    juce::String requirement="=anchor apple generic and certificate leaf[subject.OU] = \"3WKK5AGY66\"";
    if(identifier.isNotEmpty()) requirement += " and identifier \"" + identifier + "\"";
    if(!process.start(juce::StringArray{"/usr/bin/codesign","--verify","--deep","--strict","-R",requirement,bundle.getFullPathName()})
       || !process.waitForProcessToFinish(15000) || process.getExitCode()!=0)
        return juce::Result::fail("Apple signature verification failed. Nothing installed.");
    return juce::Result::ok();
}
juce::Result checkContents(const juce::File& dir) {
    juce::StringArray names;
    for (const auto& file : dir.findChildFiles(juce::File::findFilesAndDirectories, false)) {
        if (file.getFileName() == "__MACOSX") continue;
        names.add(file.getFileName());
    }
    if (names.size() != 3 || !names.contains("Share Stream Chat.app") ||
        !names.contains("Share Stream.component") || !names.contains("Share Stream.vst3"))
        return juce::Result::fail("Unexpected Setup contents.");
    return juce::Result::ok();
}
}

juce::Result installMacPayload(const juce::File& payload, const juce::File& home,
                               const juce::File& backup, juce::String& migrationNote) {
    if (auto result = checkContents(payload); result.failed()) return result;
    const auto app = home.getChildFile("Applications/Share Stream Chat.app");
    auto result = install({
        {payload.getChildFile("Share Stream Chat.app"), app},
        {payload.getChildFile("Share Stream.vst3"), home.getChildFile("Library/Audio/Plug-Ins/VST3/Share Stream.vst3")},
        {payload.getChildFile("Share Stream.component"), home.getChildFile("Library/Audio/Plug-Ins/Components/Share Stream.component")}
    }, backup, [](const auto& item) { return teamSignature(item); });
    const auto legacy = app.getSiblingFile("Share Stream.app");
    if (result.wasOk() && legacy.isDirectory() && !legacy.isSymbolicLink()
        && teamSignature(legacy, "audio.sharestream.receiver").wasOk()
        && !legacy.moveFileTo(backup.getChildFile(legacy.getFileName())))
        migrationNote = "\nThe previous receiver is still in ~/Applications.";
    return result;
}
}
