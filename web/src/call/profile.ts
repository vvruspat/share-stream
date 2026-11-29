const nameKey = "sharestream:display-name";

export function loadDisplayName(): string {
  try {
    return (localStorage.getItem(nameKey) || "").slice(0, 60);
  } catch {
    return "";
  }
}

export function saveDisplayName(name: string): void {
  try {
    if (name.trim()) localStorage.setItem(nameKey, name.trim());
    else localStorage.removeItem(nameKey);
  } catch {
    // Storage can be unavailable in private/restricted browser contexts.
    // The current session still uses the entered name.
  }
}

export function initials(name: string): string {
  const words = name
    .trim()
    .split(/[\s_.-]+/u)
    .filter(Boolean);
  if (words.length < 2)
    return Array.from(words[0] || "?")
      .slice(0, 2)
      .join("")
      .toLocaleUpperCase();
  return (Array.from(words[0])[0] + Array.from(words[words.length - 1])[0]).toLocaleUpperCase();
}
