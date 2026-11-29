#pragma once
#include <juce_core/juce_core.h>

namespace sharestream::updates {
juce::Result installMacPayload(const juce::File& payload, const juce::File& home,
                               const juce::File& backup, juce::String& migrationNote);
}
