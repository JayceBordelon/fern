import { expect, test } from "vitest"
import { refuse, type Options } from "../src/preview/screens/made"
import { enter, one } from "./screen"

const pnpm = "Use pnpm instead of npm."

const inside = async (options?: Options) => {
  const page = await enter(options), { act, click, choose, note, screens, sleep, texts } = page
  const press = async (name: string) => {
    click(name)
    await sleep(30)
  }
  act(() => screens.open("personalization"))
  await sleep(30)
  return {
    ...page,
    tap: press,
    // A note has a day, which is another one tomorrow.
    about: (name: string) => note(name).replace(/\w{3} \d{1,2}, \d{4}/, "DAY"),
    notes: () => texts(".group:has(.icon-button) > ul .row-text > :first-child"),
    does: async (name: string, action: string) => {
      await press("Actions for the note " + name)
      await choose(action)
    },
  }
}

test("A note says who wrote it, where it holds and what the user said, and so does a suggestion", async () => {
  const { about } = await inside()
  expect(about(pnpm)).toBe("By you · All projects · DAY · Rated helpful")
  expect(about("Money is an integer in cents, never a float.")).toBe("By you, from your corrections · This project · DAY · Offered with any messageYou said “amounts are cents, no floats please”You said “again: cents, not floats”")
  expect(about("Every migration has a way back, and a test for it.")).toBe("By Codex, gpt-6.3-astra · This project · DAY · Only in review · Rated not helpful")
  expect(about("The staging database is reset every night at 02:00 UTC.")).toBe("By you · This project · DAY · Paused")
  expect(about("Use npm in the examples of the docs.")).toBe("Said on 3 days · This project · Goes against “Use pnpm instead of npm.”You said “the examples should say npm”")
  // Said once, or taken back, so nothing suggests it yet.
  expect(one("details").textContent).toContain("Never change the vendor folder.Said on 1 day · This projectYou said “leave vendor alone”You also said “you can update vendor for this one”")
})

test("Notes are written, changed, paused and deleted, and the focus stays close to them", async () => {
  const { about, notes, does, press, write, question, tap, sleep, focused } = await inside(), before = notes(), next = "Never push to main or to a tag."
  const save = async (text: string) => {
    write(text)
    press("Enter", { ctrlKey: true })
    await sleep(30)
  }
  await tap("New note")
  await save("Never push to main.")
  expect([notes(), about("Never push to main."), focused()]).toEqual([["Never push to main.", ...before], "By you · This project · DAY", "New note"])
  await does("Never push to main.", "Edit")
  await save(next)
  expect([notes(), focused()]).toEqual([[next, ...before], "Actions for the note " + next])
  await does(next, "Edit")
  write("Something else")
  // One step back leaves the form, not the screen.
  press("Escape")
  await sleep(30)
  await does(next, "Pause")
  expect(about(next)).toBe("By you · This project · DAY · Paused")
  await does(next, "Delete…")
  expect(question()).toEqual([`Delete “${next}” and the quotes behind it?`, "Cancel", "Delete"])
  await tap("Delete")
  expect([notes(), focused()]).toEqual([before, "Actions for the note " + pnpm])
})

test("A suggestion becomes a note, and one that goes against a note asks first", async () => {
  const { notes, question, tap } = await inside(), before = notes(), clear = "Name a test after what breaks, not after the function."
  await tap("Save as note: " + clear)
  expect(notes()).toEqual([clear, ...before])
  await tap("Save as note: Use npm in the examples of the docs.")
  expect(question()).toEqual([`You already have a note on this: “${pnpm}” (All projects). If you keep both, the narrower one wins, then the newer one.`, "Cancel", "Replace it", "Keep both"])
  await tap("Replace it")
  expect(notes()).toEqual(["Use npm in the examples of the docs.", clear, ...before.filter((text) => text !== pnpm)])
})

const now = "Use pnpm 10 instead of npm, also in CI."

test.each([["Save mine", "Use pnpm.", false], ["Edit the new text", now, true]] as const)("When a note has changed meanwhile, the user can choose: %s", async (answer, text, open) => {
  const { all, notes, does, question, tap, write } = await inside({ raced: true })
  await does(pnpm, "Edit")
  write("Use pnpm.")
  await tap("Save")
  expect(question()).toEqual([`This note has changed since you opened it. It now says “${now}”.`, "Cancel", "Save mine", "Edit the new text"])
  await tap(answer)
  // Whoever goes on with the new text is in its field.
  expect(document.activeElement?.matches(".note-form textarea")).toBe(open)
  if (all(".note-form").length) await tap("Save")
  expect(notes()[0]).toBe(text)
})

test("Files that are not used say why, and a reset names those that it leaves", async () => {
  const { notes, note, question, tap, texts } = await inside(), file = "projects/payments-api-5f3c9a1e/staging.md"
  expect(note(file)).toBe("This looks like a password or a key. Keep those out of notes.")
  await tap("Reset…")
  expect(question()).toEqual(["Clear the correction history of all projects and keep the saved notes, or delete the personalization of this project or of all of them?", "Cancel", "Corrections only", "This project", "Everything"])
  await tap("This project")
  expect(texts(".latest")).toEqual([`Deleted for this project. 1 file stays, because Heldout can’t use it: ${file} (This looks like a password or a key. Keep those out of notes.)`])
  expect([notes(), note(file)]).toEqual([[pnpm], "This looks like a password or a key. Keep those out of notes."])
})

test("The folder with the notes opens, or a reason says why not", async () => {
  let gone = true
  const { tap, texts } = await inside({ answers: { open_notes: () => (gone ? refuse("The folder is gone.")() : null) } }), problem = () => texts(".group-end [role=alert]")
  await tap("Open the folder")
  expect(problem()).toEqual(["The folder is gone."])
  gone = false
  await tap("Open the folder")
  expect(problem()).toEqual([])
})

test("Without an answer there is a reason and a way to try again, and without a note a word about them", async () => {
  let silent = true
  const answer = refuse("The daemon does not answer."), { tap, texts } = await inside({ answers: { local_data: () => (silent ? answer() : { recall: true, learning: true, saves: true, items: [], suggestions: [], unreadable: [] }) } })
  expect(texts(".sheet [role=alert]")).toEqual(["The daemon does not answer.Try again"])
  silent = false
  await tap("Try again")
  expect([texts(".sheet [role=alert]"), texts(".none")]).toEqual([[], ["No notes yet. Write down what holds for every job, such as “Use pnpm instead of npm.”"]])
})
