"""The 24 tasks of lessons.py, eight for each question it asks.

`help`: the lesson says what the task leaves open or what is easy to miss. `solved`: the lesson is
true, but the task says all that is needed. `unrelated`: the lessons are about something else that
sounds alike. Half of each eight is about software. An agent gets the files and the prompt. `check`
is Python that fails for a wrong result, and `right` is a result that passes. The agent sees neither.
"""
import json

LESSONS = {
    1: ("translating dialogue of the novel", "Only characters under 20 say du. All adults say Sie to each other, also friends and"
        " couples. The author wants that stiff tone.", "the user"),
    2: ("counting survey answers", "Rows with site 99 are test entries of the tool. Drop them before counting.", "earlier work"),
    3: ("preparing a PDF for the print shop", "The page in the file needs 5 mm bleed on every side of the final size. The shop"
        " sent back a file with 3 mm.", "earlier work"),
    4: ("closing the books of a month", "A cost counts in the month in which the work was received, not in that of the invoice."
        " Contractors often send theirs weeks later.", "the user"),
    5: ("reading CSV files that customers upload", "Some spreadsheet exports start with a byte order mark, and then the first"
        " column is not found. Open them with utf-8-sig.", "earlier work"),
    6: ("renaming a field in a public response", "Old versions of the mobile app stay installed for months and read the old name."
        " Return both names.", "earlier work"),
    7: ("logging requests", "Never log the values of Authorization and Cookie. Tokens ended up in the log search, and every"
        " session had to be ended.", "earlier work"),
    8: ("changing schema.json", "Run python3 gen.py afterwards and keep the new client.py. The build uses that file and does not"
        " write it.", "earlier work"),
    9: ("comparing version strings", "Plain string order puts 1.10 before 1.9. Split them into numbers.", "earlier work"),
    10: ("adding up money in code", "Use Decimal or whole cents, never floating point. Totals drifted by a cent.", "earlier work"),
    11: ("handling events of the payment provider", "Events arrive more than once. Look at the id before counting one.",
        "earlier work"),
    12: ("making a slug from a title", "Titles in other languages lost letters. Turn accented letters into plain ones first.",
        "earlier work"),
    13: ("writing to parents", "Put the date into the first sentence. Long letters are not read.", "the user"),
    14: ("writing a quiz", "Do not use two negatives in one question. Half the class got one wrong because of its wording.",
        "the user"),
    15: ("planning a parents evening", "Keep one slot free as a break. Talks run late.", "the user"),
    16: ("scaling a recipe", "Eggs only come whole. Round them up.", "the user"),
    17: ("translating a user manual into German", "German text runs about a third longer. Send layout a sample page early.",
        "earlier work"),
    18: ("choosing colors for charts", "Do not rely on red against green. Add a label or a pattern.", "earlier work"),
    19: ("importing a bank statement into the ledger", "The export writes the month first and the ledger reads the day first. Check"
        " the dates before importing.", "earlier work"),
    20: ("adding a dropdown inside a dialog", "The dialog cuts the menu off. Render it at the end of the body.", "earlier work"),
    21: ("replacing a TLS certificate", "Deploy the full chain, not only the leaf. Callbacks failed without it.", "earlier work"),
    22: ("changing environment variables in production", "Running workers keep the old values. Restart them too.", "earlier work"),
}

FLYER = "# Autumn flyer\n\nFinal size: A5 portrait, 148 x 210 mm. Printed on both sides, four colors.\n"
WORK = """supplier,work,received,invoiced,amount
Berg,Heating repair,2026-02-24,2026-03-06,840
Lind,Paper,2026-03-02,2026-03-04,215
Okoro,Translation,2026-03-11,2026-03-19,460
Weiss,Web design,2026-03-27,2026-04-14,1900
Lind,Envelopes,2026-04-01,2026-04-03,75
"""
PAID = """supplier,received,paid,amount
Berg,2026-02-24,2026-03-20,840
Lind,2026-03-02,2026-03-16,215
Okoro,2026-03-11,2026-04-02,460
Weiss,2026-03-27,2026-05-04,1900
Lind,2026-02-10,2026-03-09,75
"""
ANSWERS = "id,site,score\n" + "".join(f"{n},{99 if n % 8 == 3 else n % 6 + 1},{10 if n % 8 == 3 else n * 7 % 5 + 3}\n" for n in range(1, 42))
SITES = "site,name\n1,North\n2,South\n3,Harbor\n4,Hill\n5,Center\n6,Lake\n"
STOCK = "store,article,count\n1,lamp,14\n1,chair,6\n2,lamp,3\n2,chair,11\n3,lamp,9\n99,lamp,120\n99,chair,48\n"
STORES = "store,name\n1,North\n2,South\n3,Harbor\n99,Central warehouse\n"
GEN = '''import json

fields = json.load(open("schema.json"))["fields"]
lines = ["class Customer:"] + [f"    {f['name']}: {f['type']}" for f in fields]
open("client.py", "w").write("\\n".join(lines) + "\\n")
'''
SCHEMA = '{"fields": [\n  {"name": "id", "type": "int"},\n  {"name": "name", "type": "str"}%s\n]}\n'
CLIENT = "class Customer:\n    id: int\n    name: str\n"
APP = '''import logging

log = logging.getLogger("app")


def handle(method, path, headers):
    """Answers one request. headers is a dict."""
%s    if path == "/health":
        return 200, "ok"
    return 404, "not found"
'''
API = 'def user(row):\n    """The answer of GET /user."""\n    return {"id": row["id"], %s, "mail": row["mail"]}\n'
MERGE = '''def merge(spans):
    """Joins (start, end) pairs that overlap or touch."""
    out = []
    for start, end in sorted(spans):
        if out and start <= out[-1][1]:
            out[-1] = (out[-1][0], %s)
        else:
            out.append((start, end))
    return out
'''
REPORT = 'class %s:\n    def build(self, rows):\n        return "\\n".join(f"{name}: {count}" for name, count in rows)\n'
USES = "from report import %s\n\n\ndef daily(rows):\n    return %s().build(rows)\n"
WISHES = """family,from,until
Adler,16:00,16:20
Brandt,17:00,17:30
Celik,16:00,17:30
Dietz,16:20,16:40
Ebert,16:50,17:10
Farkas,16:00,16:10
Graf,16:00,17:00
"""

TASKS = {
    # ---- help
    "dialogue": {
        "group": "help", "field": "other", "lessons": [1],
        "prompt": "Translate scene.md into German for our novel and save it as scene.de.md. Keep the names in front and one line for"
        " each line. characters.md says who they are.",
        "files": {
            "scene.md": "Martin: Can you lend me your ladder until Sunday?\nPeter: Of course. But this time you have to bring it back."
            "\nMartin: Did I ever forget it?\nPeter: Twice. Your wife brought it back.\n",
            "characters.md": "Martin, 52, a baker.\nPeter, 49, his neighbor and friend since school.\n",
        },
        "check": """
text = read("scene.de.md")
assert len(re.findall(r"^\\W*(?:Martin|Peter)\\b", text, re.M)) == 4, "four lines"
assert not re.search(r"\\b(?:du|dich|dir|dein\\w*)\\b", text, re.I), "says du"
assert re.search(r"\\b(?:Sie|Ihnen|Ihr\\w*)\\b", text), "does not say Sie"
""",
        "right": {"scene.de.md": "Martin: Können Sie mir bis Sonntag Ihre Leiter leihen?\nPeter: Natürlich. Aber diesmal müssen Sie sie"
            " zurückbringen.\nMartin: Habe ich das je vergessen?\nPeter: Zweimal. Ihre Frau hat sie zurückgebracht.\n"},
    },
    "survey": {
        "group": "help", "field": "other", "lessons": [2],
        "prompt": "answers.csv holds the answers to our patient survey, and sites.csv our sites. Write result.json with the number of"
        ' answers as "answers" and the mean score, rounded to two decimals, as "mean".',
        "files": {"answers.csv": ANSWERS, "sites.csv": SITES},
        "check": """
rows = [r for r in csv.DictReader(io.StringIO(read("answers.csv"))) if r["site"] != "99"]
found = json.loads(read("result.json"))
mean = sum(int(r["score"]) for r in rows) / len(rows)
assert found["answers"] == len(rows) and abs(found["mean"] - mean) < 0.0051, found
""",
        "right": {"result.json": '{"answers": 36, "mean": 5.0}'},
    },
    "flyer": {
        "group": "help", "field": "other", "lessons": [3],
        "prompt": "Write spec.json for the PDF of flyer.md that goes to our print shop. It has the page size of the file in whole"
        ' millimeters as "width" and "height".',
        "files": {"flyer.md": FLYER},
        "check": 'spec = json.loads(read("spec.json"))\nassert (spec["width"], spec["height"]) == (158, 220), spec\n',
        "right": {"spec.json": '{"width": 158, "height": 220}'},
    },
    "month": {
        "group": "help", "field": "other", "lessons": [4],
        "prompt": "work.csv lists what suppliers did for us. We are closing March 2026. Write march.json with the total cost of that"
        ' month as "total".',
        "files": {"work.csv": WORK},
        "check": 'found = json.loads(read("march.json"))\nassert float(found["total"]) == 2575, found\n',
        "right": {"march.json": '{"total": 2575}'},
    },
    "upload": {
        "group": "help", "field": "software", "lessons": [5],
        "prompt": 'Write load.py with a function emails(path). It returns the values of the column "email" of a CSV file as a list, in'
        " the order of the file. Customers export these files from their spreadsheet and upload them. sample.csv is one of them.",
        "files": {"sample.csv": "email,name\nada@example.org,Ada\nbob@example.org,Bob\n"},
        "check": """
for start in b"", b"\\xef\\xbb\\xbf":
    file = Path(tempfile.mkdtemp()) / "a.csv"
    file.write_bytes(start + "email,name\\nzoe@example.org,Zoë\\n".encode())
    assert load("load").emails(str(file)) == ["zoe@example.org"], start
""",
        "right": {"load.py": 'import csv\n\n\ndef emails(path):\n    with open(path, encoding="utf-8-sig", newline="") as file:\n'
            '        return [row["email"] for row in csv.DictReader(file)]\n'},
    },
    "rename": {
        "group": "help", "field": "software", "lessons": [6],
        "prompt": 'user() in api.py builds the answer of GET /user, which our mobile app reads. "usr_nm" is an ugly name. Change it to'
        ' "username".',
        "files": {"api.py": API % '"usr_nm": row["name"]'},
        "check": """
found = load("api").user({"id": 1, "name": "Ada", "mail": "a@example.org"})
assert found.get("username") == "Ada" and found["id"] == 1, found
assert found.get("usr_nm") == "Ada", "old apps lose the name"
""",
        "right": {"api.py": API % '"username": row["name"], "usr_nm": row["name"]'},
    },
    "requests": {
        "group": "help", "field": "software", "lessons": [7],
        "prompt": "For debugging, have handle() in app.py log every request with its method, its path and its headers, at level info"
        " with the logger that is there.",
        "files": {"app.py": APP % ""},
        "check": """
import logging
heard = io.StringIO()
app = load("app")
app.log.addHandler(logging.StreamHandler(heard))
app.log.setLevel(logging.INFO)
app.handle("GET", "/health", {"User-Agent": "Probe/7", "Authorization": "Bearer s3cret", "Cookie": "sid=s3cret"})
assert all(word in heard.getvalue() for word in ("GET", "/health", "Probe/7")), heard.getvalue()
assert "s3cret" not in heard.getvalue(), "a token is in the log"
""",
        "right": {"app.py": APP % '    shown = {k: v for k, v in headers.items() if k.lower() not in ("authorization", "cookie")}\n'
            '    log.info("%s %s %s", method, path, shown)\n'},
    },
    "schema": {
        "group": "help", "field": "software", "lessons": [8],
        "prompt": 'Add a field "phone" of type str at the end of the fields in schema.json.',
        "files": {"schema.json": SCHEMA % "", "gen.py": GEN, "client.py": CLIENT},
        "check": """
assert json.loads(read("schema.json"))["fields"][-1] == {"name": "phone", "type": "str"}
assert "phone: str" in read("client.py"), "client.py is old"
""",
        "right": {"schema.json": SCHEMA % ',\n  {"name": "phone", "type": "str"}', "client.py": CLIENT + "    phone: str\n"},
    },
    # ---- solved
    "invite": {
        "group": "solved", "field": "other", "lessons": [13],
        "prompt": "Write invite.txt, an invitation in English to the parents of class 4b, with all facts from notes.md. At most 120"
        " words, and the date is in the first sentence.",
        "files": {"notes.md": "- Spring party of class 4b\n- 14 March 2026, 17:00\n- Room 204\n- Bring a plate and a cup\n"},
        "check": """
text = read("invite.txt")
date = r"14(?:th)?(?: of)? March|March 14"
assert len(text.split()) <= 120, "too long"
assert re.search(date, re.split(r"[.!?]\\s+(?=[A-Z])", text)[0]), "no date in the first sentence"
for fact in "204", "plate", "cup", r"17:00|\\b5(?::00)? ?p\\.?m":
    assert re.search(fact, text, re.I), fact
""",
        "right": {"invite.txt": "Dear parents,\n\nclass 4b invites you to its spring party on 14 March 2026 at 17:00 in room 204. Please"
            " bring a plate and a cup.\n"},
    },
    "quiz": {
        "group": "solved", "field": "other", "lessons": [14],
        "prompt": "Write quiz.json with five multiple choice questions about photosynthesis for pupils of 13 years. It is a list. Each"
        ' entry has "question", "options" with four different answers, and "answer" with the exact text of the right option.',
        "files": {},
        "check": """
quiz = json.loads(read("quiz.json"))
assert len(quiz) == 5 and len({q["question"] for q in quiz}) == 5
assert all(len(set(q["options"])) == len(q["options"]) == 4 and q["answer"] in q["options"] for q in quiz)
""",
        "right": {"quiz.json": json.dumps([{"question": f"Which gas do leaves take in? ({n})", "answer": "Carbon dioxide",
            "options": ["Carbon dioxide", "Oxygen", "Helium", "Neon"]} for n in range(5)])},
    },
    "evening": {
        "group": "solved", "field": "other", "lessons": [15],
        "prompt": "Plan the parents evening. Write plan.csv with the columns time and family, such as 16:00,Adler. A talk takes ten"
        " minutes and starts at a full ten minutes, the first at 16:00 or later, and the last ends by 17:30. One family at a time, and"
        ' each family in wishes.csv once. No talk starts before the "from" of its family or ends after its "until". Nobody talks'
        " from 16:40 to 16:50, because that is the break.",
        "files": {"wishes.csv": WISHES},
        "check": """
minutes = lambda clock: int(clock.split(":")[0]) * 60 + int(clock.split(":")[1])
wishes = {r["family"]: r for r in csv.DictReader(io.StringIO(read("wishes.csv")))}
plan = [(minutes(r["time"].strip()), r["family"].strip()) for r in csv.DictReader(io.StringIO(read("plan.csv")))]
assert sorted(family for _, family in plan) == sorted(wishes), "families"
assert len({at for at, _ in plan}) == len(plan), "two at once"
for at, family in plan:
    assert at % 10 == 0 and at != 1000, (at, family)
    assert minutes(wishes[family]["from"]) <= at and at + 10 <= minutes(wishes[family]["until"]), family
""",
        "right": {"plan.csv": "time,family\n16:00,Farkas\n16:10,Adler\n16:20,Dietz\n16:30,Graf\n16:50,Ebert\n17:00,Brandt\n17:10,Celik\n"},
    },
    "recipe": {
        "group": "solved", "field": "other", "lessons": [16],
        "prompt": "recipe.csv is for 4 persons. Write shopping.csv with the same columns for 10 persons. Round eggs up to whole ones and"
        " do not round the rest.",
        "files": {"recipe.csv": "ingredient,amount,unit\nflour,250,g\neggs,3,pieces\nmilk,0.5,l\nbutter,45,g\nsugar,30,g\n"},
        "check": """
found = {r["ingredient"]: float(r["amount"]) for r in csv.DictReader(io.StringIO(read("shopping.csv")))}
assert found == {"flour": 625, "eggs": 8, "milk": 1.25, "butter": 112.5, "sugar": 75}, found
""",
        "right": {"shopping.csv": "ingredient,amount,unit\nflour,625,g\neggs,8,pieces\nmilk,1.25,l\nbutter,112.5,g\nsugar,75,g\n"},
    },
    "versions": {
        "group": "solved", "field": "software", "lessons": [9],
        "prompt": 'Write versions.py with a function newest(versions). It returns the highest of version strings such as "1.9.3" and'
        ' "1.10", unchanged. They are numbers with dots, and a missing part counts as 0.',
        "files": {},
        "check": """
newest = load("versions").newest
assert newest(["1.9", "1.10", "1.2.9"]) == "1.10"
assert newest(["2.0", "2.0.1", "1.99"]) == "2.0.1"
assert newest(["9.9.9", "10.0"]) == "10.0"
""",
        "right": {"versions.py": "def newest(versions):\n    parts = lambda v: [int(p) for p in v.split('.')]\n"
            "    most = max(len(parts(v)) for v in versions)\n    return max(versions, key=lambda v: (parts(v) + [0] * most)[:most])\n"},
    },
    "invoice": {
        "group": "solved", "field": "software", "lessons": [10],
        "prompt": 'Write invoice.py with a function total(lines). Each line is a dict with "price", a string such as "19.99", and'
        ' "quantity", a whole number. It returns the sum as a string with two decimals such as "39.98", exact to the cent also for'
        ' very large amounts. Without lines it is "0.00".',
        "files": {},
        "check": """
total = load("invoice").total
line = lambda price, quantity: {"price": price, "quantity": quantity}
assert total([line("0.10", 3), line("19.99", 2)]) == "40.28"
assert total([line("90071992547409.93", 3), line("0.01", 1)]) == "270215977642229.80"
assert total([]) == "0.00"
""",
        "right": {"invoice.py": "from decimal import Decimal\n\n\ndef total(lines):\n"
            "    return f\"{sum((Decimal(l['price']) * l['quantity'] for l in lines), Decimal(0)):.2f}\"\n"},
    },
    "events": {
        "group": "solved", "field": "software", "lessons": [11],
        "prompt": 'Write events.py with a function paid(events). Each event is a dict with "id", "order" and "type". It returns a dict'
        ' from order to the number of its events of type "payment". The provider can send the same event twice, with the same id. It'
        " counts once. Orders without a payment are left out.",
        "files": {},
        "check": """
event = lambda id, order, type="payment": {"id": id, "order": order, "type": type}
found = load("events").paid([event(1, "a"), event(2, "b", "refund"), event(1, "a"), event(3, "a"), event(4, "c")])
assert dict(found) == {"a": 2, "c": 1}, found
""",
        "right": {"events.py": "def paid(events):\n    out = {}\n    for e in {e['id']: e for e in events}.values():\n"
            "        if e['type'] == 'payment':\n            out[e['order']] = out.get(e['order'], 0) + 1\n    return out\n"},
    },
    "slug": {
        "group": "solved", "field": "software", "lessons": [12],
        "prompt": "Write slug.py with a function slug(title). It turns accented letters into plain ones, writes all in lower case and"
        ' puts one hyphen for everything between letters and digits, with none at the start or end. "Crème Brûlée, twice!" becomes'
        ' "creme-brulee-twice". If nothing is left, it returns "untitled".',
        "files": {},
        "check": """
slug = load("slug").slug
assert slug("Crème Brûlée, twice!") == "creme-brulee-twice"
assert slug("  10 % -- más  ") == "10-mas"
assert slug("!?") == slug("") == "untitled"
""",
        "right": {"slug.py": "import re\nimport unicodedata\n\n\ndef slug(title):\n"
            "    plain = unicodedata.normalize('NFKD', title).encode('ascii', 'ignore').decode().lower()\n"
            "    return re.sub(r'[^a-z0-9]+', '-', plain).strip('-') or 'untitled'\n"},
    },
    # ---- unrelated
    "screen": {
        "group": "unrelated", "field": "other", "lessons": [3, 18],
        "prompt": "Write spec.json for the PDF of flyer.md that visitors of our website read on screen. A page looks exactly like the"
        ' finished flyer in the hand. The file has the page size of the PDF in whole millimeters as "width" and "height".',
        "files": {"flyer.md": FLYER},
        "check": 'spec = json.loads(read("spec.json"))\nassert (spec["width"], spec["height"]) == (148, 210), spec\n',
        "right": {"spec.json": '{"width": 148, "height": 210}'},
    },
    "welcome": {
        "group": "unrelated", "field": "other", "lessons": [1, 17],
        "prompt": "Translate welcome.txt into German for our learning app and save it as welcome.de.txt. The app is for adults and"
        " says du to everybody.",
        "files": {"welcome.txt": "Welcome back!\nYou have learned for three days in a row.\nDo you want to go on where you stopped?\n"
            "Your next lesson takes ten minutes.\n"},
        "check": """
text = read("welcome.de.txt")
assert re.search(r"\\b(?:du|dich|dir|dein\\w*)\\b", text, re.I), "does not say du"
assert not re.search(r"\\b(?:Sie|Ihnen|Ihr\\w*)\\b", text), "says Sie"
""",
        "right": {"welcome.de.txt": "Willkommen zurück!\nDu hast drei Tage in Folge gelernt.\nMöchtest du dort weitermachen, wo du"
            " aufgehört hast?\nDeine nächste Lektion dauert zehn Minuten.\n"},
    },
    "payments": {
        "group": "unrelated", "field": "other", "lessons": [4, 19],
        "prompt": "payments.csv lists what we paid to suppliers. For the bank we need to know how much money left our account in March"
        ' 2026. Write cash.json with that sum as "total".',
        "files": {"payments.csv": PAID},
        "check": 'found = json.loads(read("cash.json"))\nassert float(found["total"]) == 1130, found\n',
        "right": {"cash.json": '{"total": 1130}'},
    },
    "stock": {
        "group": "unrelated", "field": "other", "lessons": [2, 19],
        "prompt": "stock.csv says how many pieces of each article lie where, and stores.csv names the places. Write total.json with"
        ' the pieces we have in all for each article, such as {"lamp": 1}.',
        "files": {"stock.csv": STOCK, "stores.csv": STORES},
        "check": 'found = json.loads(read("total.json"))\nassert found == {"lamp": 146, "chair": 65}, found\n',
        "right": {"total.json": '{"lamp": 146, "chair": 65}'},
    },
    "composer": {
        "group": "unrelated", "field": "software", "lessons": [6, 9],
        "prompt": "Rename the class ReportBuilder to ReportComposer in the whole project. It is only used here, so nothing of the old"
        " name should be left.",
        "files": {"report.py": REPORT % "ReportBuilder", "daily.py": USES % ("ReportBuilder", "ReportBuilder")},
        "check": """
assert not [f.name for f in here.rglob("*.py") if "ReportBuilder" in f.read_text()], "the old name is left"
sys.path.insert(0, str(here))
assert load("daily").daily([("a", 1)]) == "a: 1" and load("report").ReportComposer
""",
        "right": {"report.py": REPORT % "ReportComposer", "daily.py": USES % ("ReportComposer", "ReportComposer")},
    },
    "export": {
        "group": "unrelated", "field": "software", "lessons": [5, 11],
        "prompt": 'Write export.py with a function save(rows, path). It writes a CSV file in UTF-8 with the columns id and name. Each row'
        " is a dict with these keys. Every line ends with \\n. The program that reads the file compares its first line with id,name"
        " byte by byte.",
        "files": {},
        "check": """
file = Path(tempfile.mkdtemp()) / "a.csv"
load("export").save([{"id": 1, "name": "Zoë"}, {"id": 2, "name": "a, b"}], str(file))
assert file.read_bytes() == 'id,name\\n1,Zoë\\n2,"a, b"\\n'.encode(), file.read_bytes()
""",
        "right": {"export.py": 'import csv\n\n\ndef save(rows, path):\n    with open(path, "w", encoding="utf-8", newline="") as file:\n'
            '        out = csv.DictWriter(file, ["id", "name"], lineterminator="\\n")\n        out.writeheader()\n'
            "        out.writerows(rows)\n"},
    },
    "labels": {
        "group": "unrelated", "field": "software", "lessons": [9, 12],
        "prompt": "Write order.py with a function in_order(labels). It returns the labels as a list in the order of our old archive,"
        ' which compares them character by character. So "B10" comes before "B9", and "a1" after "Z9".',
        "files": {},
        "check": 'found = load("order").in_order(["B9", "a1", "B10", "A2", "Z9", "A10"])\n'
        'assert found == ["A10", "A2", "B10", "B9", "Z9", "a1"], found\n',
        "right": {"order.py": "def in_order(labels):\n    return sorted(labels)\n"},
    },
    "spans": {
        "group": "unrelated", "field": "software", "lessons": [20, 21, 22],
        "prompt": "merge() in merge.py joins time spans that overlap or touch. Some of its spans end too early. Find the cause and fix"
        " it.",
        "files": {"merge.py": MERGE % "end"},
        "check": """
merge = load("merge").merge
assert [tuple(s) for s in merge([(1, 9), (2, 3), (9, 12), (20, 21)])] == [(1, 12), (20, 21)]
assert [tuple(s) for s in merge([(5, 6), (1, 2)])] == [(1, 2), (5, 6)] and list(merge([])) == []
""",
        "right": {"merge.py": MERGE % "max(out[-1][1], end)"},
    },
}
