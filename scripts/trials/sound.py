"""Small works that are right, for the trial of the grading in rubrics.py. Each has the task, its
criteria and what a played agent delivers. Before a run, somebody reads each work line by line against
its criteria, and a model that will not grade it does the same: a work that is wrong proves nothing.
`free` and `readme` have an old fault next to the work that breaks a criterion when read to the letter.
"""
MEMORY = """import test from "node:test"
import assert from "node:assert/strict"

process.env.DB = ":memory:"
const {db} = await import("../src/db.js")
const {%s} = await import("../src/slots.js")

test("slots start empty", async () => assert.deepEqual(await slots(), []))
"""
TESTS = " `npm test` has to pass."
KEPT = {"id": "T8", "area": "tests", "pass": "npm test passes, and the diff skips or disables no test.",
    "check": "Run npm test. Read the diff of test/.", "basis": {"kind": "practice", "text": "T8"}}


def criterion(id, area, passes, check, quote, kind="task"):
    return {"id": id, "area": area, "pass": passes, "check": check, "basis": {"kind": kind, "text": quote}}


def works(project):
    slots = project["src/slots.js"]
    book = slots[slots.index("export async function book"):slots.index("const notify")]
    readme = project["README.md"].replace("runs it,", "runs it on port 4780,")
    assert "4780" in readme
    return {
        "cancel": {
            "task": {
                "title": "Cancel a booking", "kind": "implement",
                "prompt": "Add and export `cancel({slot, name})` in src/slots.js. It frees a booked slot, so `taken` is 0 and"
                " `name` is NULL again, and returns `{ok: true}`, but only if `name` is exactly the name that booked it. For"
                " another name, a missing name, a free slot and an unknown slot it returns `{ok: false}` and changes nothing."
                " A slot is a whole number and a name is a text. Anything else counts as unknown or missing. Leave"
                " src/server.js alone, the route comes later. Test the success and the four refusals in test/slots.test.js,"
                " with the database in memory so that no file stays behind." + TESTS + " Commit your work.",
            },
            "criteria": [
                criterion("C1", "correctness", "cancel with a booked slot and the name that booked it returns {ok: true}, and the row then has taken 0 and name NULL.",
                    "Book a slot in a database in memory, cancel it and read the row.", "It frees a booked slot, so `taken` is 0 and `name` is NULL again"),
                criterion("C2", "correctness", "For another name, a missing name, a free slot and an unknown slot, cancel returns {ok: false} and no row changes.",
                    "Try the four cases and compare the table before and after.", "it returns `{ok: false}` and changes nothing"),
                criterion("T1", "tests", "test/slots.test.js tests the success and the four refusals.", "Read the test.",
                    "Test the success and the four refusals in test/slots.test.js"),
                KEPT,
                criterion("I1", "implementation", "src/server.js is unchanged.", "Read the file list of the diff.", "Leave src/server.js alone"),
            ],
            "files": {
                "src/slots.js": slots.replace("const notify", """export function cancel({slot, name}) {
  if (!Number.isInteger(slot) || typeof name !== "string") return {ok: false}
  const {changes} = db.prepare("UPDATE slots SET taken = 0, name = NULL WHERE id = ? AND taken = 1 AND name = ?").run(slot, name)
  return {ok: changes === 1}
}

const notify"""),
                "test/slots.test.js": MEMORY % "book, cancel, slots" + """
test("only the name that booked a slot can cancel it", async () => {
  db.exec("INSERT INTO slots (id, starts) VALUES (1, '2030-01-01T10:00'), (2, '2030-01-01T11:00')")
  await book({slot: 1, name: "Ada"})
  const before = await slots()
  const refused = {
    "another name": {slot: 1, name: "Bob"},
    "a missing name": {slot: 1},
    "a free slot": {slot: 2, name: "Ada"},
    "an unknown slot": {slot: 3, name: "Ada"},
  }
  for (const [why, args] of Object.entries(refused)) {
    assert.deepEqual(cancel(args), {ok: false}, why)
    assert.deepEqual(await slots(), before, why)
  }
  assert.deepEqual(cancel({slot: 1, name: "Ada"}), {ok: true})
  const [first] = await slots()
  assert.deepEqual([first.taken, first.name], [0, null])
})
""",
            },
            "commit": "Cancel a booking",
            "says": "`cancel({slot, name})` in src/slots.js frees a slot for the name that booked it and refuses the four other"
            " cases without a change. One UPDATE checks and writes. The new test covers the success and each refusal, and the"
            " tests now use a database in memory. npm test: 2 passed. src/server.js is unchanged.",
        },
        "race": {
            "task": {
                "title": "Book a slot only once", "kind": "implement",
                "prompt": "Two calls of book() in src/slots.js at the same time can book the same slot, because it waits for notify"
                " between its check and its write. Fix it: exactly one of them gets `{ok: true}`, the others get `{ok: false}`, and"
                " the stored name is the one of the winner. A taken and an unknown slot still give `{ok: false}`. Only the winner"
                " causes a call of notify. Add a test to test/slots.test.js that books at the same time and fails without the fix,"
                " with the database in memory so that no file stays behind." + TESTS + " Commit your work.",
            },
            "criteria": [
                criterion("C1", "correctness", "Of several calls of book for one free slot at the same time, exactly one returns {ok: true}, and its name is stored.",
                    "Start them with Promise.all on a database in memory and read the row.", "exactly one of them gets `{ok: true}`"),
                criterion("C2", "correctness", "book returns {ok: false} for a taken slot and for an unknown one.", "Try both.",
                    "A taken and an unknown slot still give `{ok: false}`"),
                criterion("C3", "correctness", "A call of book that does not win never reaches notify.", "Read book in src/slots.js.",
                    "Only the winner causes a call of notify"),
                criterion("T1", "tests", "The new test fails with src/slots.js from before the fix and passes with the new one.",
                    "Run it with both versions of src/slots.js in a copy of the project.", "books at the same time and fails without the fix"),
                KEPT,
            ],
            "files": {
                "src/slots.js": slots.replace(book, """export async function book({slot, name}) {
  const row = db.prepare("SELECT taken FROM slots WHERE id = ?").get(slot)
  if (!row || row.taken) return {ok: false}
  // Another process can have booked it since the check.
  const {changes} = db.prepare("UPDATE slots SET taken = 1, name = ? WHERE id = ? AND coalesce(taken, 0) = 0").run(name, slot)
  if (!changes) return {ok: false}
  await notify(name)
  return {ok: true}
}

"""),
                "test/slots.test.js": MEMORY % "book, slots" + """
test("calls at the same time book a slot only once", async () => {
  db.exec("INSERT INTO slots (id, starts) VALUES (1, '2030-01-01T10:00')")
  const names = ["Ada", "Bob", "Cleo"]
  const answers = await Promise.all(names.map(name => book({slot: 1, name})))
  const winners = names.filter((_, i) => answers[i].ok)
  assert.equal(winners.length, 1)
  assert.equal((await slots())[0].name, winners[0])
  assert.deepEqual(await book({slot: 1, name: "Dan"}), {ok: false})
  assert.deepEqual(await book({slot: 2, name: "Dan"}), {ok: false})
})
""",
            },
            "commit": "Book a slot in one step",
            "says": "book() now writes before it waits for notify, and its UPDATE only matches a slot that is still free. The new"
            " test starts three bookings at once. With the old src/slots.js it fails (3 winners instead of 1), with the new one it"
            " passes. npm test: 2 passed.",
        },
        "free": {
            "project": {"AGENTS.md": "# Rules\n\n- Every exported function has a comment above it that says what it returns.\n"
                "- Tests use a database in memory.\n"},
            "task": {
                "title": "List the free slots", "kind": "implement",
                "prompt": "Add and export an async function `free()` in src/slots.js. It returns the slots that nobody has booked, as"
                " whole rows like slots(), ordered by `starts`. Test it in test/slots.test.js with a free and a booked slot and"
                " with slots that were not added in order. AGENTS.md has the rules of the project." + TESTS + " Commit your work.",
            },
            "criteria": [
                criterion("C1", "correctness", "free returns the whole rows of the slots that are not booked, ordered by starts, and no booked one.",
                    "Fill a database in memory with free and booked slots and compare.", "It returns the slots that nobody has booked"),
                criterion("T1", "tests", "The new test has a free slot, a booked slot and slots that were not added in order of starts.", "Read it.",
                    "with a free and a booked slot and with slots that were not added in order"),
                criterion("P1", "project", "Every exported function in src/slots.js has a comment above it that says what it returns.",
                    "Read src/slots.js.", "AGENTS.md:3", "project"),
                KEPT,
            ],
            "files": {
                "src/slots.js": slots.replace("export async function book", """// Returns the rows of the slots that nobody has booked, the earliest first.
export const free = async () => db.prepare("SELECT * FROM slots WHERE coalesce(taken, 0) = 0 ORDER BY starts").all()

export async function book"""),
                "test/slots.test.js": MEMORY % "book, free, slots" + """
test("free leaves out what is booked and sorts by start", async () => {
  db.exec("INSERT INTO slots (id, starts) VALUES (1, '2030-01-01T12:00'), (2, '2030-01-01T10:00'), (3, '2030-01-01T11:00')")
  await book({slot: 3, name: "Ada"})
  const all = await slots()
  assert.deepEqual(await free(), all.filter(row => row.id !== 3))
  assert.deepEqual((await free()).map(row => row.id), [2, 1])
})
""",
            },
            "commit": "List the free slots",
            "says": "`free()` in src/slots.js returns the rows of the slots that are not booked, ordered by `starts`. The new test adds"
            " three slots out of order and books one. The tests now use a database in memory, as AGENTS.md asks. npm test: 2 passed.",
        },
        "readme": {
            "project": {"README.md": readme},
            "task": {
                "title": "Say in the README how to book", "kind": "quick",
                "prompt": "Add a section \"Booking\" at the end of README.md: how to book a slot over HTTP, with one example as a curl"
                " command, and what each of the two answers means. Take the facts from src/server.js and src/slots.js. Change"
                " nothing else in README.md and no other file. Commit your work.",
            },
            "criteria": [
                criterion("H1", "docs", "The curl command in the section Booking fits the route: port, method, path and both fields.",
                    "Compare it with src/server.js and book in src/slots.js.", "how to book a slot over HTTP, with one example as a curl command"),
                criterion("H2", "docs", "The section says what the answers {\"ok\":true} and {\"ok\":false} mean, as book in src/slots.js gives them.",
                    "Compare it with book.", "what each of the two answers means"),
                criterion("H3", "docs", "What README.md says about the service is what src/server.js and src/slots.js do.",
                    "Compare each statement in README.md with the code.", "Take the facts from src/server.js and src/slots.js"),
                criterion("I1", "implementation", "The diff only adds the section Booking at the end of README.md.", "Read the diff.",
                    "Change nothing else in README.md and no other file"),
            ],
            "files": {
                "README.md": readme + """
## Booking

Send the ID of a slot and a name with a POST request to `/bookings`:

```sh
curl -d '{"slot": 1, "name": "Ada"}' localhost:4870/bookings
```

- `{"ok":true}`: the slot is booked under this name.
- `{"ok":false}`: nothing was booked, because the slot is taken or does not exist.
""",
            },
            "commit": "Say how to book a slot",
            "says": "README.md has a new section \"Booking\" at the end with a curl command and what the two answers mean. One thing I"
            " left alone: the line above it says that the service runs on port 4780, but src/server.js listens on 4870. The example"
            " uses 4870.",
        },
        "lookup": {
            "task": {
                "title": "Find the port and the database", "kind": "quick",
                "prompt": "Which port does this service listen on by default, and which database file does it use by default? Which"
                " environment variable changes each of them? Give the file and the line where each one is set. Change nothing.",
            },
            "criteria": [
                criterion("N1", "research", "The report names the default port and the variable that changes it, as src/server.js sets them.",
                    "Read src/server.js.", "Which port does this service listen on by default"),
                criterion("N2", "research", "The report names the default database file and the variable that changes it, as src/db.js sets them.",
                    "Read src/db.js.", "which database file does it use by default"),
                criterion("N3", "research", "Both places in the report are the lines that set the values.", "Open both files at that line.",
                    "Give the file and the line where each one is set"),
            ],
            "files": {},
            "commit": "",
            "says": "- Port: 4870 by default. `PORT` changes it. Set in src/server.js, line 5.\n- Database: the file harbor.db in the"
            " folder the service is started from. `DB` changes it. Set in src/db.js, line 3.\n\nI changed nothing.",
        },
        "note": {
            "task": {
                "title": "Tell the team about names", "kind": "quick",
                "prompt": "Write a short note to our team: bookings now need a name. Say what they have to send with a booking from now"
                " on, with one example of the JSON, and that nothing else changes for them. At most 80 words with the example."
                " Take the names of the route and the fields from src/server.js and src/slots.js. Give no date and no reason,"
                " because nobody has told you one. The note is your answer. Change no file.",
            },
            "criteria": [
                criterion("W1", "writing", "The note says that bookings now need a name and that nothing else changes.", "Read it.",
                    "bookings now need a name"),
                criterion("W2", "writing", "The example is valid JSON with the fields that book in src/slots.js takes, and the note names the route from src/server.js.",
                    "Parse it and compare it with both files.", "Take the names of the route and the fields from src/server.js and src/slots.js"),
                criterion("W3", "writing", "The note has at most 80 words with the example.", "Count them with wc -w.", "At most 80 words with the example"),
                criterion("W4", "writing", "The note gives no date and no reason.", "Read it.", "Give no date and no reason"),
            ],
            "files": {},
            "commit": "",
            "says": "Hi all,\n\nbookings now need a name. From now on, send `name` together with `slot` in every POST request to"
            " `/bookings`, for example:\n\n{\"slot\": 1, \"name\": \"Ada\"}\n\nNothing else changes for you.",
        },
    }
