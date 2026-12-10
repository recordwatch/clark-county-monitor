// The county lists every name in capitals ("MCDONALD, KAYLA JO"). For display
// we turn that into title case ("McDonald, Kayla Jo"). This is a best guess:
// capitals don't say whether a name is "McDonald" or "Mcdonald", "De La Cruz"
// or "de la Cruz", so some names will come out differently from how the person
// writes them. The stored data is never changed, only what's shown.

// Suffixes written a fixed way rather than as ordinary words.
const SUFFIXES = { JR: 'Jr', SR: 'Sr', II: 'II', III: 'III', IV: 'IV' }

export function displayName(name) {
  if (!name) return name
  // Leave alone anything that already has lowercase letters: someone typed it on purpose.
  if (name !== name.toUpperCase()) return name
  return name
    .toLowerCase()
    // Every run of letters starts with a capital: covers spaces, hyphens
    // (Foley-Solis) and apostrophes (O'Neil), accented letters included.
    .replace(/\p{L}+/gu, word => SUFFIXES[word.toUpperCase()] ?? word[0].toUpperCase() + word.slice(1))
    // Mc names: McDonald, McClain. (Mac is left alone: Mack, Macy.)
    .replace(/\bMc(\p{Ll})/gu, (_, c) => 'Mc' + c.toUpperCase())
}
