// The spoken and on-screen form of a speech line: bracketed tags like [laughter] (an OmniVoice habit) are
// removed, and runs of whitespace collapse to one space with the ends trimmed.
export function stripSpeechTags(text: string): string {
  return text.replace(/\[[^[\]]*\]/g, "").replace(/\s+/g, " ").trim();
}
