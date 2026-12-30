// The keyboard, as the system of the user names and reports it.
export const mac = /Mac/.test(navigator.platform)

// A key with the one that starts a shortcut here, as in "⌘K" or "Ctrl+K".
export const chord = (key: string) => (mac ? "⌘" : "Ctrl+") + key

// An input method ends a word with keys that mean something else here. WebKit reports the last of them once the word is over,
// and only its old code tells.
export const composes = ({ isComposing, keyCode }: KeyboardEvent) => isComposing || keyCode === 229
