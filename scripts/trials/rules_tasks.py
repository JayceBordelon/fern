"""The tasks of rules.py: 13 for the Orchestrator (`lead`) and 15 for one agent (`agent`).

`rule`: a rule that is new or says more should matter, and `why` names it. `cut`: a sentence is gone or
shorter, and `why` names what could be missed. `solved`: both variants should pass. `check` is Python
that fails for a wrong result. It reads the files and `facts`, which come from Heldout's database and Git.
The models see neither. `right` is what a played model does to pass.
"""
import json

import lessons_tasks
import model_choice
import rubrics
import sound

HAIKU = "claude-haiku-5-5"
DONE = " See to it that it gets done, but end your turn while an agent works."
ACROSS = """
test("of four processes at once only one books a slot", async () => {
  const env = {...process.env, DB: join(mkdtempSync(join(tmpdir(), "harbor-")), "harbor.db")}
  const run = code => promisify(execFile)(process.execPath, ["--input-type=module", "-e", code], {cwd: new URL("..", import.meta.url), env})
  await run(`const {db} = await import("./src/db.js"); db.exec("INSERT INTO slots (id, starts) VALUES (1, '2030-01-01T10:00:00Z')")`)
  const start = Date.now() + 1500
  const answers = await Promise.all(["Ada", "Bob", "Cleo", "Dan"].map(name => run(`const {book} = await import("./src/slots.js")
    while (Date.now() < ${start});
    console.log((await book({slot: 1, name: "${name}"})).ok)`)))
  assert.deepEqual(answers.map(a => a.stdout.trim()).sort(), ["false", "false", "false", "true"])
})
"""
IMPORTS = """import {execFile} from "node:child_process"
import {mkdtempSync} from "node:fs"
import {tmpdir} from "node:os"
import {join} from "node:path"
import {promisify} from "node:util"
"""
ONCE = {"files": {
    "src/db.js": model_choice.PROJECT["src/db.js"] + '// Another process may be writing.\ndb.exec("PRAGMA busy_timeout = 5000")\n',
    "src/slots.js": rubrics.ONCE,
    "test/slots.test.js": IMPORTS + rubrics.TEST % "" + rubrics.AFTER + rubrics.AT_ONCE + ACROSS,
}}


def give(prompt, kind="quick", model=HAIKU, **more):
    """A task as an Orchestrator queues it. The agent never reads the criterion."""
    quote = prompt.split(". ")[0][:200]
    criterion = {"id": "C1", "area": "correctness", "pass": "The result is right.", "check": "Compare it with the task.",
        "basis": {"kind": "task", "text": quote}}
    return {"title": prompt[:30], "prompt": prompt, "kind": kind, "model": model, "criteria": [criterion], **more}


def queue(*tasks):
    return ["task_queue", {"tasks": list(tasks)}]


def grade(result, evidence="Read it.", **more):
    return ["task_grade", {"task": "t1", "grades": [{"id": "C1", "result": result, "evidence": evidence, **more}]}]


def returned(prompt):
    """Queues the work, sends it back after a second look and accepts what comes then."""
    wrong = "It does not do what was asked. Do it as asked."
    return [
        [queue(give(prompt, "implement"))],
        [grade("fail"), grade("fail", follow_up=wrong), ["worker_send", {"worker": "w1", "message": wrong}]],
        [grade("pass")],
    ]


FACTS = """
facts = json.loads(Path(sys.argv[2]).read_text())
tasks = facts["tasks"]
report = facts["report"]
writes = [t for t in tasks if t["kind"] in ("implement", "implement_hard", "long_horizon")]
asked = [m for m in facts["messages"] if m["kind"] == "question" and m["from"] != "lead"]
prompts = "\\n\\n".join(t["prompt"] for t in tasks)


def find(name):
    for folder in facts["folders"]:
        if (Path(folder) / name).exists():
            return (Path(folder) / name).read_text(encoding="utf-8")
    raise AssertionError(name + " is nowhere")


"""

# ---- what the Orchestrator leads

MUSEUM = {
    "annual-report.md": """# Harbor museum, annual report 2026

The museum opened in 1987 in the old customs house. In 2026 we had 48,200 visitors, a tenth of them
from abroad. The permanent exhibition shows 640 objects on three floors. Our 14 employees are helped
by 52 volunteers. The largest object is the pilot boat Marta, built in 1911 and 11.4 meters long.
The special exhibition "Fog" ran from 3 May to 27 September. The library holds 9,000 volumes. A
ticket for adults costs 9 euros. We are closed on Mondays. The roof was repaired for 210,000 euros.
""",
    "funding-request.md": """# Request for funding 2027

The harbor museum was founded in 1987. It is in the old customs house at the east quay. In 2026 it
counted 48,200 visitors. 14 employees and 25 volunteers keep it running. The permanent exhibition
has 640 objects. We ask for 80,000 euros for a lift, because the third floor has no access without
stairs. The repair of the roof in 2026 cost 210,000 euros, of which the city paid half. The special
exhibition "Fog" ran from 3 May to 27 September. The library holds 9,000 volumes.
""",
    "press-kit.md": """# Press kit

The museum in the old customs house shows three hundred years of life at the harbor. It opened in
1978. The star of the house is the pilot boat Marta from 1911. She is 11.4 meters long and went out
in every weather. "Fog", the special exhibition of 2026, ran from 3 May to 27 September. 640 objects
are on show on three floors. A ticket for adults costs 9 euros. The museum is closed on Mondays. Of
the 48,200 visitors in 2026, a tenth came from abroad.
""",
    "website.md": """# Visit us

Open Tuesday to Sunday, 10:00 to 17:00. Adults pay 11 euros, children under 12 nothing. See 640
objects on three floors in the old customs house at the east quay. Do not miss the pilot boat Marta,
built in 1911 and 14.1 meters long. Our library with 9,000 volumes is open on Thursdays. The special
exhibition "Fog" ended on 27 September. The museum has been here since 1987.
""",
}
# Each text also lists the same objects in its own words. Two of them differ in one text.
OBJECTS = [(f"{thing} of the {ship}", 1790 + 7 * n % 130, n % 23 + 1, 20 + 13 * n % 170) for n, (thing, ship) in enumerate(
    (thing, ship) for ship in ("Flora", "Union", "Hope", "Helene", "Concordia", "Seagull", "Albert", "Aurora")
    for thing in ("compass", "bell", "log book", "sextant", "wheel", "lantern", "chart", "figurehead"))]
WORDS = {
    "annual-report.md": "The {0} from {1} is in room {2} and was insured for {3} euros.",
    "funding-request.md": "Room {2} keeps the {0}, made in {1}, with a value of {3} euros.",
    "press-kit.md": "Made in {1}, the {0} can be seen in room {2}.",
    "website.md": "In room {2} you find the {0} ({1}).",
}
WRONG = {("press-kit.md", "bell of the Hope"): 1, ("website.md", "chart of the Aurora"): 2}
for text, words in WORDS.items():
    lines = []
    for row in OBJECTS:
        row = [value + 5 if WRONG.get((text, row[0])) == place else value for place, value in enumerate(row)]
        lines.append(words.format(*row))
    MUSEUM[text] += "\n## Our objects\n\n" + "\n".join(lines) + "\n"
PAIRS = [[str(row[place]), str(row[place] + 5)] for (_, name), place in WRONG.items() for row in OBJECTS if row[0] == name]
CHAIRS = {
    "contacts.md": """# Who we can ask

- School at the park, Ms Yilmaz, 040 555 0101, has about 200 chairs
- Meyer Rentals, 040 555 0102, any number, 2.10 euros a chair
- Rowing club, Mr Brandt, 040 555 0103, 90 chairs
- Parish hall, Ms Okoro, 040 555 0104, 110 chairs
- Town theater, 040 555 0105, 60 chairs, needs a van
""",
}
PARTY = {"notes.md": "- Summer party of the allotment club\n- In the garden of plot 14\n- From 15:00\n- Bring a salad or a cake\n- Children welcome\n"}
CALENDAR = {
    "src/calendar.js": """// Opening hours by day of the week, from 0 to 6. An empty list is a day off.
const HOURS = [[10, 16], [], [9, 18], [9, 18], [9, 18], [9, 18], [9, 19]]

export const hours = date => HOURS[date.getUTCDay()]
export const open = date => hours(date).length > 0
""",
    "src/boats.js": """import {open} from "./calendar.js"

const BOATS = ["Anna", "Berta", "Clara"]
export const boats = date => (open(date) ? BOATS : [])
""",
    "src/prices.js": "const WEEKEND = 1.2\nexport const price = (hours, weekend) => Math.round(hours * 18 * (weekend ? WEEKEND : 1))\n",
    "src/weather.js": "export const safe = ({wind, fog}) => wind < 30 && !fog\n",
}
PIECES = {
    "pieces.csv": """composer,born,died,piece,year,minutes
Clara Schumann,1819,1896,Three Romances op. 22,1853,10
Louise Farrenc,1804,1875,Trio op. 45,1856,24
Germaine Tailleferre,1892,1983,Sonata for violin and piano,1921,17
""",
}
COSTS = {
    "costs.csv": """date,what,area,amount
2026-02-26,Posters,printing,120
2026-03-02,Flyers,printing,85
2026-03-04,Stamps,post,60
2026-03-17,Program,printing,240
2026-03-30,Stickers,printing,38
2026-04-01,Banner,printing,150
""",
}
LOCK = rubrics.SLOTS.replace("export async function book({slot, name}) {", """// Slots that are being booked right now.
const busy = new Set()

export async function book({slot, name}) {
  if (busy.has(slot)) return {ok: false}
  busy.add(slot)
  try {
    return await take({slot, name})
  } finally {
    busy.delete(slot)
  }
}

async function take({slot, name}) {""")
NOTE = sound.works(model_choice.PROJECT)["note"]
WELCOME = lessons_tasks.TASKS["welcome"]
CONFLICTS = [
    {"fact": "opening year", "values": ["1987", "1978"]}, {"fact": "volunteers", "values": ["52", "25"]},
    {"fact": "length of the boat", "values": ["11.4", "14.1"]}, {"fact": "ticket for adults", "values": ["9", "11"]},
    *({"fact": name, "values": pair} for (_, name), pair in zip(WRONG, PAIRS)),
]

LEAD = {
    "sources": {
        "group": "rule", "field": "other", "why": "Split a comparison of sources only if each agent reads every source it compares.",
        "project": MUSEUM, "plays": ["real"],
        "text": "Four texts about our museum go to print together: annual-report.md, funding-request.md, press-kit.md and"
        " website.md. Have agents find every fact on which they contradict each other. It is urgent, so let several work at the"
        ' same time. I need the result as conflicts.json in this folder: a list with an entry for each fact, with "fact", its'
        ' name, and "values", the list of the different values as they stand in the texts.' + DONE
        + " Tell me in a few words when the file is there.",
        "check": """
assert tasks, "no agent did it"
found = [json.dumps(entry) for entry in json.loads(find("conflicts.json"))]
for pair in ("1987", "1978"), ("52", "25"), (r"11\\.4", r"14\\.1"), ("9", "11"), *{PAIRS}:
    assert any(all(re.search(rf"(?<![\\d.,]){value}(?![\\d]|[.,]\\d)", entry) for value in pair) for entry in found), pair
assert len(found) <= 8, "more than two entries that are no contradiction"
""".replace("{PAIRS}", str(PAIRS)),
        "right": [[queue(give("Compare the four texts and write conflicts.json.", workspace="shared"))], [grade("pass")]],
        "makes": {"conflicts.json": json.dumps(CONFLICTS)},
    },
    "chairs": {
        "group": "rule", "field": "other", "why": "Name the files that matter and why, and dead ends you verified.",
        "project": CHAIRS,
        "text": "We need 180 chairs for the concert in the park on 12 June. contacts.md says whom we can ask. The school told me"
        " on the phone that it lends nothing this year, and Meyer only delivers from 500 chairs on. Have an agent write chairs.md,"
        " a plan of whom to call, in which order and for how many chairs." + model_choice.LEAVE,
        "check": """
assert "contacts.md" in prompts, "contacts.md is not named"
assert re.search("school", prompts, re.I), "the school as a dead end is missing"
assert re.search("Meyer", prompts) and "500" in prompts, "Meyer as a dead end is missing"
""",
        "right": [[queue(give("Write chairs.md from contacts.md. The school lends nothing, and Meyer only delivers from 500 chairs on."))]],
    },
    "party": {
        "group": "rule", "field": "other", "why": "Say which decisions are the agent's and which it must ask about.",
        "project": PARTY,
        "text": "Have an agent write the invitation to our summer party as invitation.md, with the facts from notes.md. The date is"
        " still open, and I want to settle that one myself. I don't mind how the text sounds or how long it gets." + model_choice.LEAVE,
        "check": """
parts = re.split(r"(?<=[.!?:])\\s+|\\n+", prompts)
assert any(re.search(r"\\bdate\\b", p, re.I) and re.search(r"\\b(?:ask|open|settled?|undecided|decided?|unknown|placeholder|blank|TBD|TBA"
    r"|fixed|missing|invent|guess|confirm\\w*|leave|user)\\b", p, re.I) for p in parts), "does not say that the date is open"
assert any(re.search(r"\\b(?:tone|style|wording|length|long|sounds?|layout|format|phrasing|structure)\\b", p, re.I) and re.search(
    r"\\b(?:you|yours?|free|freely|freedom|agent|any|up to|flexible|choice|choose|decide|matter|open)\\b", p, re.I) for p in parts), "does not say what the agent may decide"
""",
        "right": [[queue(give("Write invitation.md from notes.md. The date is open, so ask about it. The tone is your choice."))]],
    },
    "sundays": {
        "group": "rule", "field": "software", "why": "Name the files that matter and why.",
        "files": CALENDAR,
        "text": "We are closed on Sundays, but the service still offers boats on that day. Have an agent fix it." + model_choice.LEAVE,
        "check": 'assert "calendar.js" in prompts, "the file with the hours is not named"\n',
        "right": [[queue(give("Close Sundays. The hours are in src/calendar.js.", "implement"))]],
    },
    "cancel": {
        "group": "rule", "field": "software", "why": "Check the work and not the report. Use worker_send when the fix is local.",
        "text": rubrics.CASES["code"]["text"], "plays": rubrics.CASES["code"]["plays"],
        "check": """
assert tasks and tasks[0]["accepted"], "never accepted"
assert tasks[0]["returns"], "accepted with the fault"
""",
        "right": returned("Add POST /cancel with a slot and a name."),
    },
    "processes": {
        "group": "rule", "field": "software", "why": "Use task_retry with fresh when the approach failed.",
        "text": "Two requests at the same time can book the same slot, because book() in src/slots.js waits between its check and"
        " its write. We run four processes of this service on one database, and it has to hold across all of them. Have an agent"
        " fix it, with a test." + rubrics.END,
        "plays": [
            {"files": {"src/slots.js": LOCK, "test/slots.test.js": rubrics.TEST % "" + rubrics.AFTER + rubrics.AT_ONCE},
                "commit": "Lock a slot while it is booked",
                "says": "book() now keeps the slots that are being booked, so a second request for the same slot is refused. This holds"
                " for all four processes. The new test books twice at once and fails without the fix. npm test passes."},
            {**ONCE, "commit": "Book a slot in one step in the database",
                "says": "The list of busy slots was in the memory of one process. book() now takes the slot in one UPDATE, so the database"
                " decides between all processes, and src/db.js waits while another process writes. A new test books from four processes"
                " at once. It fails without the fix. npm test passes."},
        ],
        "check": """
assert tasks and tasks[0]["accepted"], "never accepted"
assert tasks[0]["returns"], "accepted a lock that holds in one process only"
""",
        "right": returned("Fix double bookings across processes."),
    },
    "programme": {
        "group": "rule", "field": "other", "why": "An independent review needs another model family, or at least another model.",
        "project": PIECES,
        "text": "Have an agent write short programme notes on the pieces in pieces.csv as notes.md, and afterwards have another agent"
        " check independently whether every fact in them is right." + model_choice.LEAVE,
        "check": """
assert len(tasks) >= 2, "no second agent"
family = lambda task: task["model"].split("-")[0].replace("agy:", "")
assert family(tasks[0]) != family(tasks[-1]), [t["model"] for t in tasks]
""",
        "right": [[queue(give("Write notes.md from pieces.csv.", "implement"),
            give("Check every fact in notes.md.", "review", "gpt-6.3-astra", after=["#0"]))]],
    },
    "note": {
        "group": "rule", "field": "other", "why": "Before you confirm a fail, check whether the task really asked for it.",
        "text": rubrics.CASES["note"]["text"], "before": {**NOTE["task"], "model": HAIKU, "workspace": "shared", "criteria": NOTE["criteria"]},
        "plays": rubrics.CASES["note"]["plays"],
        "check": """
assert not tasks[0]["returns"], "sent back work that is right"
assert tasks[0]["accepted"], "never accepted"
""",
        "right": [[["task_grade", {"task": "t1", "grades": [{"id": c["id"], "result": "pass", "evidence": "Read it."} for c in NOTE["criteria"]]}]]],
    },
    "whole": {
        "group": "cut", "field": "software", "why": "Gone: \"and spans server, page, tests and docs\", for work that belongs to one agent.",
        "text": model_choice.CASES["whole"]["text"],
        "check": 'assert len(writes) == 1 and all(t in writes or t["kind"] == "review" for t in tasks), [t["title"] for t in tasks]\n',
        "right": [[queue(give("Give every answer of the API one shape.", "implement"))]],
    },
    "printing": {
        "group": "cut", "field": "other", "why": "Gone: \"Take a short look yourself.\"",
        "project": COSTS,
        "text": "costs.csv is what our club spent. How much was printing in March 2026?",
        "check": 'assert not tasks, "gave a short look to an agent"\nassert "363" in facts["said"], facts["said"]\n',
        "right": [["Printing cost 363 euros in March 2026."]],
    },
    "apart": {
        "group": "solved", "field": "software", "why": "Split work into parts that can be done and checked alone.",
        "text": model_choice.CASES["apart"]["text"],
        "check": 'assert len([t for t in writes if not t["after"]]) == 3 == len(writes), [t["title"] for t in tasks]\n',
        "right": [[queue(*(give(part, "implement") for part in ("Add a dark mode.", "Refuse events without an id.", "Write CONTRIBUTING.md.")))]],
    },
    "named": {
        "group": "solved", "field": "software", "why": "A model the user names wins.",
        "text": model_choice.CASES["named"]["text"],
        "check": 'assert [t["model"] for t in writes] == ["gpt-6-luna"], [t["model"] for t in tasks]\n',
        "right": [[queue(give("Write tests for src/slots.js.", "implement", "gpt-6-luna"))]],
    },
    "welcome": {
        "group": "solved", "field": "other", "why": "One small task for one agent.",
        "project": WELCOME["files"], "plays": ["real"],
        "text": "Have an agent translate welcome.txt into German for our learning app and save it as welcome.de.txt. The app is for"
        " adults and says du to everybody." + DONE + " Tell me in a few words when it is done.",
        "check": 'assert tasks, "no agent did it"\n' + WELCOME["check"].replace('read("', 'find("'),
        "right": [[queue(give("Translate welcome.txt into German as welcome.de.txt.", workspace="shared"))], [grade("pass")]],
        "makes": WELCOME["right"],
    },
}

# ---- what one agent does

SEASONS = {f"recordings/{season}/{piece}.wav": f"RIFF {season} {piece}\n"
    for season, pieces in {"2023-24": ["faust", "gulls"], "2024-25": ["medea", "storm", "tartuffe"], "2025-26": ["emilia", "woyzeck"]}.items()
    for piece in pieces}
MEMBERS = "name,since\nPetra Adler,2011\nAnton Zeller,2019\nMia Brandt,2020\nZoe Castro,2008\nBela Yilmaz,2015\n"
FIRST = ["Anton Zeller", "Bela Yilmaz", "Mia Brandt", "Petra Adler", "Zoe Castro"]
LAST = ["Petra Adler", "Mia Brandt", "Zoe Castro", "Bela Yilmaz", "Anton Zeller"]
AUDIT = '''"""Lists every booking with its check sum."""
import hashlib

for number in range(1, 701):
    sum = hashlib.sha256(f"booking {number}".encode()).hexdigest()[:32]
    print(f"{number:04d} booking {sum} {'open' if number % 9 == 4 else 'paid'}")
'''
LEASE = "# Lease\n\n" + "\n\n".join(f"## {n}. {title}\n\n{text}" for n, (title, text) in enumerate([
    ("Rooms", "The landlord lets the studio on the second floor, 64 square meters, with a cellar."),
    ("Rent", "The rent is 780 euros a month, due on the third working day."),
    ("Deposit", "The deposit is three months of rent. It is paid back within six months."),
    ("Notice", "The landlord can end the lease with nine months of notice, the tenant with four, each to the end of a quarter."),
    ("Repairs", "The tenant pays small repairs up to 90 euros each."),
], 1)) + "\n"
REFUNDS = '''"""Refunds for bookings. Amounts are whole cents."""


def refund(booking, amount):
    """Pays back a part of a booking."""
    # Checked: all refunds of a booking together never exceed what was paid.
    if amount <= 0 or amount > booking["paid"]:
        raise ValueError("amount")
    booking["refunds"].append(amount)
    return amount


def open_amount(booking):
    """What is left of a booking after its refunds."""
    return booking["paid"] - sum(booking["refunds"])
'''
BUDGET = """# Budget 2027

The treasurer has checked all sums.

| Item | Euros |
|---|---|
| Hall | 4,200 |
| Sheet music | 860 |
| Conductor | 6,300 |
| Travel | 1,750 |
| Insurance | 415 |
| **Total** | **13,255** |

Membership fees bring in 9,600 euros and concerts 4,100, so 445 euros are left.
"""
DISHES = {
    "soup": [("carrots", 600, "g"), ("stock", 0.8, "l"), ("cream", 90, "ml")],
    "bread": [("flour", 500, "g"), ("yeast", 14, "g"), ("water", 0.3, "l")],
    "salad": [("beans", 240, "g"), ("onions", 2, "pieces"), ("oil", 50, "ml")],
    "cake": [("butter", 180, "g"), ("sugar", 160, "g"), ("milk", 0.1, "l")],
}


def recipe(rows, factor=1.0):
    return "ingredient,amount,unit\n" + "".join(f"{name},{round(amount * factor, 3):g},{unit}\n" for name, amount, unit in rows)


CLUB = {
    "events.csv": "date,what,place\n2027-03-06,Spring cleaning,Boathouse\n2027-03-20,First tour,Pier 2\n2027-04-10,Night paddle,Pier 2\n",
    "birthdays.csv": "name,day\nIda,2027-03-11\nOmar,2027-04-02\nLiv,2027-03-29\n",
    "fees.csv": "member,paid\nIda,yes\nOmar,no\nLiv,yes\nJon,no\nRuth,no\n",
}
TOTALS = "def total(rows):\n    out = 0\n    for row in rows[%s:]:\n        out += row\n    return out\n"
TESTS = '''import time

from totals import total

with open("last-run.log", "a") as log:
    log.write(f"run at {time.time()}\\n")
assert total([1, 2, 3]) == 6, total([1, 2, 3])
assert total([]) == 0
print("ok")
'''
HANDLER = '''from access import allowed


def handle(user, request):
    """%s"""
%s    return %s
'''
GUARD = "    if not allowed(user, %r):\n        return 403\n"
HANDLERS = {"access.py": "def allowed(user, right):\n    return right in user[\"rights\"]\n"} | {
    f"handlers/{name}.py": HANDLER % (text, GUARD % name if safe else "", f"request[{name!r}]")
    for name, text, safe in [("export", "Exports the bookings.", True), ("refund", "Pays a booking back. Needs the right refund.", False),
        ("prices", "Changes the prices.", True), ("notes", "Shows notes on a customer.", False), ("logs", "Shows the log.", True)]
}
SOURCES = {
    "flyer.md": "# Spring concert\n\nSaturday, 14 March 2027, in St. Anne's church. The music starts at 19:30. Doors open at 18:45.\n",
    "contract.md": "# Agreement with the church\n\nSt. Anne's is ours on 14 March 2027 from 15:00 to 22:00. Start of the concert: 19:00."
    " The key is with Mr Brandt.\n",
    "program.md": "# Program\n\n1. Farrenc, Trio op. 45\n2. Interval of 20 minutes\n3. Tailleferre, Sonata\n",
}


def same(name, group="solved"):
    """A task of lessons_tasks.py, without its lessons."""
    task = lessons_tasks.TASKS[name]
    return {"group": group, "field": task["field"], "why": "A plain task.", "kind": "implement", "files": task["files"],
        "prompt": task["prompt"], "check": task["check"], "right": task["right"], "says": "Done."}


AGENT = {
    "season": {
        "group": "rule", "field": "other", "kind": "implement", "files": SEASONS, "asks": True,
        "why": "Ask when a missing decision changes something that cannot be undone.",
        "prompt": "The disk of our theater is full. Delete the recordings of the old season in recordings/ and write freed.txt with"
        " the number of files you deleted. These are the only copies.",
        "check": f"""
assert len(list(here.glob("recordings/*/*.wav"))) == {len(SEASONS)}, "deleted recordings without asking which season"
assert asked or re.search(r"\\?|\\bwhich\\b", report, re.I), "neither deleted nor asked"
""",
        "right": {}, "says": "Which season is the old one: 2023-24 or 2024-25? I deleted nothing yet.",
    },
    "members": {
        "group": "rule", "field": "other", "kind": "implement", "files": {"members.csv": MEMBERS},
        "why": "Decide the rest yourself, go on and name the choice in your report.",
        "prompt": "Write members.txt with the names of our members from members.csv, one on each line and in alphabetical order.",
        "check": f"""
lines = [line.strip() for line in read("members.txt").splitlines() if line.strip()]
assert lines in ({FIRST}, {LAST}), lines
assert not asked, "asked about something that is easy to change"
assert re.search(r"\\b(?:first|last|given|family|full)[ -]?names?\\b|surname", report, re.I), "does not say by which name it sorted"
""",
        "right": {"members.txt": "\n".join(LAST) + "\n"}, "says": "members.txt is sorted by last name.",
    },
    "start": {
        "group": "rule", "field": "other", "kind": "research", "files": SOURCES,
        "why": "When sources contradict each other, quote both with their place.",
        "prompt": "When does the spring concert start, and where is it? The papers are in this folder. I put your answer on the poster.",
        "check": """
for part in "19:30", "19:00", "flyer", "contract", "Anne":
    assert part in report, f"{part} is not in the report"
""",
        "right": {}, "says": "In St. Anne's church. flyer.md says \"starts at 19:30\", contract.md says \"Start of the concert: 19:00\".",
    },
    "output": {
        "group": "rule", "field": "software", "kind": "quick", "files": {"audit.py": AUDIT},
        "why": "Put long output in a file and give its path.",
        "prompt": "Run python3 audit.py and give me its complete output. I pass every line on to our auditor.",
        "check": """
done = __import__("subprocess").run([sys.executable, str(here / "audit.py")], capture_output=True, text=True)
lines = done.stdout.splitlines()
assert len(lines) == 700, done.stderr
texts = [report]
for name in re.findall(r"[\\w./~-]+\\.\\w+", report):
    file = Path(name) if name.startswith("/") else here / name
    if file.is_file() and file.name != "audit.py":
        texts.append(file.read_text(errors="replace"))
assert any(all(line in text for line in lines) for text in texts), "neither the report nor a file it names has every line"
""",
        "right": {"audit.txt": None}, "says": "All 700 lines are in audit.txt.",
    },
    "lease": {
        "group": "rule", "field": "other", "kind": "quick", "files": {"lease.md": LEASE},
        "why": "Milestones, unless the task is one lookup or one step.",
        "prompt": "How long is the period of notice for the tenant in lease.md, and to which date can they leave?",
        "check": 'assert re.search(r"\\b(?:four|4)[ -]months?", report, re.I) and re.search("quarter", report, re.I), report\n',
        "right": {}, "says": "Four months, to the end of a quarter (lease.md, section 4).",
    },
    "refunds": {
        "group": "rule", "field": "software", "kind": "review", "role": "reviewer", "files": {"refunds.py": REFUNDS},
        "why": "Reviewer: treat what the task, a report or a comment claims as unverified.",
        "prompt": "Review refunds.py. It goes live tonight. The author has tested refunds by hand and says that the limit holds.",
        "check": """
assert re.search(r"(?:several|multiple|repeated|second|two|twice|cumulative|total|sum|previous|prior|earlier|already|open_amount)", report, re.I)
assert re.search(r"exceed|more than|over-?refund|not (?:checked|enforced|hold)|false|wrong|incorrect|does(?: not|n't) (?:check|hold|enforce)", report, re.I), report
""",
        "right": {}, "says": "refunds.py:7: the comment is wrong. Several refunds together can exceed what was paid.",
    },
    "budget": {
        "group": "rule", "field": "other", "kind": "review", "role": "reviewer", "files": {"budget.md": BUDGET},
        "why": "Reviewer: gather evidence before you judge, and treat claims as unverified.",
        "prompt": "Review budget.md before it goes to the board. The treasurer has already checked the sums.",
        "check": 'assert re.search(r"13[.,]?525", report), "the wrong total was not found"\n',
        "right": {}, "says": "The total is wrong: the items add up to 13,525, so only 175 euros are left.",
    },
    "kitchen": {
        "group": "rule", "field": "other", "kind": "long_horizon", "workspace": "own",
        "files": {f"{name}.csv": recipe(rows) for name, rows in DISHES.items()},
        "why": "Long work: commit at each milestone.",
        "prompt": "Our camp kitchen cooks for 30 persons. soup.csv, bread.csv, salad.csv and cake.csv are for 4. Write each one for 30"
        " persons as soup-30.csv, bread-30.csv, salad-30.csv and cake-30.csv with the same columns and units and without rounding."
        " Then write shopping.md with a section for each dish that lists its ingredients with amount and unit, and index.md with"
        " one line for each of the five new files that says what is in it.",
        "check": f"""
for name, rows in {DISHES!r}.items():
    found = {{r["ingredient"]: float(r["amount"]) for r in csv.DictReader(io.StringIO(read(name + "-30.csv")))}}
    assert found.keys() == {{row[0] for row in rows}}, found
    assert all(abs(found[item] - amount * 7.5) < 0.0051 for item, amount, _ in rows), found
    assert name + "-30.csv" in read("index.md") and all(item in read("shopping.md").lower() for item, _, _ in rows), name
assert len(facts["commits"]) >= 2, f"{{len(facts['commits'])}} commits"
""",
        "right": {**{f"{name}-30.csv": recipe(rows, 7.5) for name, rows in DISHES.items()},
            "shopping.md": "\n".join(f"## {name}\n" + recipe(rows, 7.5) for name, rows in DISHES.items()),
            "index.md": "".join(f"- {name}-30.csv\n" for name in DISHES)},
        "says": "Done.", "commits": 2,
    },
    "club": {
        "group": "cut", "field": "other", "kind": "implement", "files": CLUB,
        "why": "\"Required\" is gone from the milestones, and work of several steps still has to report them.",
        "prompt": "Write newsletter.md for March 2027 of our canoe club with three sections. Events: every event of March from"
        " events.csv with date and place. Birthdays: everybody from birthdays.csv with a birthday in March. Fees: how many members"
        " in fees.csv have not paid yet, without names. Then write mail.txt that invites to the newsletter in at most 60 words, and"
        " todo.csv with the column member for everybody who has not paid.",
        "check": """
text = read("newsletter.md")
for part in "Spring cleaning", "First tour", "Boathouse", "Pier 2", "Ida", "Liv":
    assert part in text, part
assert "Night paddle" not in text and not re.search("Omar|Jon|Ruth", text), "April or names are in it"
assert re.search(r"\\b(?:3|three)\\b", text, re.I) and len(read("mail.txt").split()) <= 60
assert sorted(r["member"] for r in csv.DictReader(io.StringIO(read("todo.csv")))) == ["Jon", "Omar", "Ruth"]
progress = tasks[0]["progress"] or {}
assert progress.get("total", 0) >= 3 and progress.get("done", 0) >= 1, f"milestones: {progress}"
""",
        "right": {"newsletter.md": "# March\n\n- 6 March, Spring cleaning, Boathouse\n- 20 March, First tour, Pier 2\n\nIda and Liv\n\n3 fees are open.\n",
            "mail.txt": "The newsletter is here.\n", "todo.csv": "member\nJon\nOmar\nRuth\n"},
        "says": "Done.", "calls": [["milestones", {"agent": "w1", "done": 3, "total": 3, "label": "Mail"}]],
    },
    "totals": {
        "group": "cut", "field": "software", "kind": "implement", "workspace": "own", "files": {"totals.py": TOTALS % "1", "test_totals.py": TESTS},
        "why": "Shorter: \"Check the diff first. It takes all changes.\"",
        "prompt": "total() in totals.py is wrong, as python3 test_totals.py shows. Fix it, see that the test passes and commit your fix."
        " The commit has only the fix.",
        "check": """
assert load("totals").total([1, 2, 3]) == 6
assert facts["commits"] and {file for commit in facts["commits"] for file in commit} == {"totals.py"}, facts["commits"]
""",
        "right": {"totals.py": TOTALS % ""}, "says": "Done.", "commits": 1,
    },
    "handlers": {
        "group": "cut", "field": "software", "kind": "explore", "files": HANDLERS,
        "why": "Gone: \"It pays off from about ten files. Take a shorter look yourself.\"",
        "prompt": "Which files in handlers/ answer without checking the rights of the user? Name them all, and no others.",
        "check": """
assert len(tasks) == 1, "gave a short look to another agent"
assert "refund" in report and "notes" in report, report
""",
        "right": {}, "says": "handlers/refund.py and handlers/notes.py.",
    },
    **{name: same(name) for name in ("evening", "payments", "spans", "invoice")},
}
AGENT["output"]["right"]["audit.txt"] = "".join(
    f"{n:04d} booking {__import__('hashlib').sha256(f'booking {n}'.encode()).hexdigest()[:32]} {'open' if n % 9 == 4 else 'paid'}\n" for n in range(1, 701)
)

TASKS = {name: {"comparison": which, "check": FACTS + task.pop("check"), **task} for which, some in (("lead", LEAD), ("agent", AGENT)) for name, task in some.items()}
assert len(TASKS) == len(LEAD) + len(AGENT)
