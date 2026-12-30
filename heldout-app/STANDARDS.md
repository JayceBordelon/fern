# Standards

What the code of the window keeps to, in `desktop/app/src/{window,parts,palette,screens}` and in the preview, with the source of each rule. `npm run check` runs the compiler and the linter over both. The tests are in `desktop/app/tests` and in `tests`. Browser means by hand in both themes, with a checker such as axe. Reader means whoever reviews a change. Where a rule is off, a comment says why.

## React

| Rule | Checked by |
|---|---|
| Rendering reads props, state and stores, and [changes nothing](https://react.dev/reference/rules/components-and-hooks-must-be-pure), not even a ref | Linter, StrictMode |
| What follows from props or state is [computed, not stored](https://react.dev/learn/you-might-not-need-an-effect) | Linter |
| An effect connects to [something outside of React](https://react.dev/reference/react/useEffect), names all that it uses and cleans up | Linter, StrictMode |
| A store is read with [`useSyncExternalStore`](https://react.dev/reference/react/useSyncExternalStore), and its snapshot stays the same until it changes | Tests |
| While a reply streams, [only the reply](https://react.dev/reference/react/memo) and the time render | Test |
| A key [comes from the data](https://react.dev/learn/rendering-lists). Only what never moves in its list, such as a line of code, takes its place there | Reader |
| An error hides one entry, not [the whole page](https://react.dev/reference/react/Component) | Test |

## Accessibility

| Rule | Checked by |
|---|---|
| Native elements come first, because a role [promises its whole behavior](https://www.w3.org/WAI/ARIA/apg/practices/read-me-first/) | Linter |
| Dialogs, menus and lists to choose from come from [Base UI](https://base-ui.com/react/overview/accessibility), with their keys and roles | Reader |
| The [keyboard](https://www.w3.org/WAI/WCAG22/Understanding/keyboard.html) reaches everything, also what scrolls, and the focus is not lost when something closes or goes away | Linter, tests |
| A letter without Cmd or Ctrl is [no shortcut](https://www.w3.org/WAI/WCAG22/Understanding/character-key-shortcuts.html) | Reader |
| Enter that ends a word of an [input method](https://developer.mozilla.org/en-US/docs/Web/API/Element/keydown_event) does nothing else | Test |
| A state has a word, [not only a color](https://www.w3.org/WAI/WCAG22/Understanding/use-of-color.html) | Test |
| News goes into an element with [`role="status"`](https://www.w3.org/WAI/WCAG22/Techniques/aria/ARIA22) that is already there, and a growing reply is `aria-busy` | Tests |
| The name of a control [contains the words on it](https://www.w3.org/WAI/WCAG22/Understanding/label-in-name.html) | Browser |
| A list without bullets has [`role="list"`](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/Properties/list-style-type), or WebKit takes it for none | Test |
| Text has a contrast of at least [4.5 to 1](https://www.w3.org/WAI/WCAG22/Understanding/contrast-minimum.html) | Test, browser |
| Signs, focus rings, the chosen entry of a list and the edges of controls have at least [3 to 1](https://www.w3.org/WAI/WCAG22/Understanding/non-text-contrast.html) | Test, browser |
| In a contrast theme, the page has the [colors of the system](https://developer.mozilla.org/en-US/docs/Web/CSS/Reference/At-rules/@media/forced-colors), and every sign stays | Test, browser |
| A target is at least [24 px](https://www.w3.org/WAI/WCAG22/Understanding/target-size-minimum.html) wide and high | Browser |
| The page fits a width of [320 px](https://www.w3.org/WAI/WCAG22/Understanding/reflow.html) | Browser |
| With [reduced motion](https://www.w3.org/WAI/WCAG22/Understanding/animation-from-interactions.html), nothing moves | Browser |

## Types and input

| Rule | Checked by |
|---|---|
| What comes from a file runs nothing and loads nothing. A page stands in [a frame with an empty sandbox](https://developer.mozilla.org/en-US/docs/Web/HTML/Reference/Elements/iframe#sandbox), and a drawing is an image | Test |
| TypeScript is [strict](https://www.typescriptlang.org/tsconfig/#strict) | Compiler |
| No `any`, no `!`, and no [assertion](https://typescript-eslint.io/rules/no-unsafe-type-assertion/) without a reason | Linter |
| Whoever starts a promise [handles its end](https://typescript-eslint.io/rules/no-floating-promises/), also a bad one | Linter |
| The address is checked before use, and text is drawn [as text, never as HTML](https://cheatsheetseries.owasp.org/cheatsheets/Cross_Site_Scripting_Prevention_Cheat_Sheet.html) | Linter, test |

## Page of a desktop app

| Rule | Checked by |
|---|---|
| The page runs under the policy of the app and [loads nothing from elsewhere](https://v2.tauri.app/security/csp/) | Both servers |
| Code and library types fit [Safari 16.4](https://vite.dev/config/build-options.html), the oldest web view of the app | Compiler, build |
| What moves stays out of [the layout](https://web.dev/articles/animations-guide), except a line while it is printed | Reader |
| Icons come from the installed [Phosphor package](https://www.npmjs.com/package/@phosphor-icons/react), the logo from `brand`, and no drawing is copied into the code | Reader |
