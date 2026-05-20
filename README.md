# Your Study Assistant — The Story

Habiba has a marketing midterm in sixteen days. On her laptop sits the usual pile:
lecture slide decks, a few PowerPoint files from class, chapter notes. The old plan
was the only plan — reread everything the night before and hope enough sticks.

This time she drags those files onto her study assistant and tells it she wants to
study them.

It doesn't dump everything back at her. It quietly reads through the material and
breaks it into small, digestible pieces — each about ten or fifteen minutes of
focused study, the length of a coffee break. It asks a couple of plain questions:
what subject is this, which course and professor, which chapter. Then one more:
*is there a quiz or exam coming up?* Habiba says yes — the midterm, in sixteen
days. From that moment everything becomes a countdown to that date.

After that, every time she opens it she's greeted like a person, not a filing
cabinet: "Your marketing midterm is in sixteen days. You've finished three of
seven pieces in Chapter 1. Want to keep going?" One word — yes — and she's
studying. No setup, no hunting for where she left off.

When she studies a piece, the assistant actually *teaches* it. First it explains
the idea clearly and briefly — and here's the part that matters: it only ever uses
her own course's words and examples. It will never invent a definition, never
wander into something the professor didn't say, never quietly "improve" the
material. If her slides are unclear, it tells her they're unclear instead of
guessing. What she studies is exactly what she'll be tested on.

Then it checks that it landed. A few quick questions — some multiple choice, some
short answers, some true-or-false. Get one right, it moves on. Get one wrong, it
doesn't just hand over the answer; it gives a nudge and lets her try again. Still
stuck, it explains it properly and moves forward — no endless loops, no making her
feel small. At the end of each piece it marks, honestly, whether she's solid on it
or whether it's worth coming back to, and it remembers exactly which idea tripped
her up.

Life happens. One evening she's halfway through a question when she has to leave.
She just closes it. Days later she comes back, and it doesn't make her restart the
chapter — it puts her back on that exact question, with the exact same questions in
front of her, as if she never left. If she'd stopped cleanly between pieces
instead, it simply starts her on the next one. Either way she never loses her
place and never loses her progress.

When she's worked through enough of the chapter, she can ask for a real test — a
dress rehearsal for the exam. It builds a proper mixed test covering everything
she's studied, scores it, and shows the breakdown topic by topic, not just one
number. If she did well across the board, she's done. If some topics came out
weak, it doesn't just note it — it runs a focused second round on exactly those
weak spots, scores again, and gives her an honest final read: here's where you
stand, here's what's still shaky, here's what to review before the exam.

Everything she does is saved in her own folder on her own computer — her progress,
her scores, what she flagged, the original files. Nothing lives in the cloud,
nothing needs the internet. She could copy that folder to another laptop and pick
up mid-sentence. And because it only ever does one thing at a time, an extra
window opened by accident can't scramble her records.

That's the whole idea. You bring the material your course actually gave you. It
turns passive rereading into something active and tracked: explained, checked,
remembered, tested, and always anchored to the date that matters. It meets you
where you stopped, tells you the truth about what you know, and points at what to
do next.

For Habiba, the midterm stopped being a wall of slides to cram and became a short,
clear list: a few pieces left, two topics to firm up, one rehearsal to pass.

---

## Setting up on your laptop (Windows)

You need four things installed. This takes about 5-10 minutes.

### Step 1 — Install Node.js (if you don't have it)

1. Go to https://nodejs.org
2. Download the **LTS** version (the big green button)
3. Run the installer, click Next through everything
4. Open a terminal (press `Win + R`, type `cmd`, press Enter) and type:
   ```
   node --version
   ```
   If you see a version number (like `v20.x.x`), you're good.

### Step 2 — Install Python and Microsoft MarkItDown

MarkItDown is what turns PDFs and PowerPoints into clean Markdown before the
assistant breaks them into study units.

1. Install **Python 3.10 or newer** from https://www.python.org/downloads/
2. Open a new terminal and type:
   ```
   python --version
   ```
   If you see `Python 3.10` or higher, you're good.
3. Install MarkItDown:
   ```
   pip install "markitdown[pdf,pptx]"
   ```
4. Verify it is available:
   ```
   markitdown --help
   ```

### Step 3 — Install Claude Code

1. In the same terminal, type:
   ```
   npm install -g @anthropic-ai/claude-code
   ```
2. Once it finishes, type:
   ```
   claude --version
   ```
   You should see a version number.

### Step 4 — Set up the study assistant

1. Open a terminal and navigate to where you want your study folder:
   ```
   cd D:\AI\habiba\study assistant
   ```
   (Or wherever you cloned/downloaded this folder)

2. Install the dependencies:
   ```
   npm install
   ```

3. Start Claude Code:
   ```
   claude
   ```

4. Type `/study` and press Enter.

That's it. The first time you run `/study`, it will ask you to name your study
companion, pick a personality, and set your preferences. After that, every time
you come back, just type `/study` and you're studying.

### What you'll need each time

1. Open a terminal
2. `cd` to the study assistant folder
3. Type `claude`
4. Type `/study`

Your companion remembers everything — where you left off, what you got wrong,
how many days you've been studying in a row. Just show up.

---

## Using it on your phone

The Claude mobile app (iOS/Android) supports conversations but not Claude Code
skills directly. Here's how to study from your phone:

1. **Open the Claude app** on your phone
2. **Start a new conversation**
3. Tell it: "I want to study. My study assistant is on my laptop at
   `D:\AI\habiba\study assistant`. Can you help me review?"
4. For full skill features (file ingestion, tracked progress, tests), use the
   laptop. The phone is good for quick review conversations.

**Pro tip:** Your study data lives in the `Brain/` folder. If you sync that
folder (OneDrive, Google Drive, etc.), you can access your notes from anywhere.
The actual skill needs Claude Code on a computer to run.

---

## Getting started, in plain terms

1. **Hand it your files.** Drop in your lecture slides or PowerPoint notes and say
   you want to study them.
2. **Answer three small questions.** Subject, course, chapter — and whether
   there's an exam coming. (No exam? That's fine — it still works, just without
   the countdown.)
3. **Study a piece at a time.** It explains, asks, listens, and keeps score.
4. **Come back whenever.** It always knows exactly where you were and what's next.
5. **Rehearse before the exam.** Take a full test; it shows you, topic by topic,
   what's solid and what needs one more pass.

That's it. No accounts, no internet, no setup ritual — just your material, turned
into a plan you can actually follow.

---

## Personality — your study companion

The first time you run `/study`, you'll create your study companion:

- **Give it a name** — whatever you want to call it
- **Pick a personality** — playful, sarcastic, encouraging, tough love, dramatic,
  or chill. Pick 2-3 traits that match your energy.
- **Choose a nickname** — what you want to hear when you nail a question

From that point on, every message has personality. It celebrates when you're
crushing it, teases when you mess up, and gets dramatic at milestones. The longer
you study with it, the more behaviors unlock — inside jokes, streak celebrations,
comeback reactions when you've been away.

You can change any of this anytime by saying "edit profile" during a study session.

---

## What's under the hood

- **Microsoft MarkItDown ingest** — PDFs and PowerPoints are converted to
  Markdown first, with the older built-in converters kept as a fallback if
  MarkItDown is not available
- **Spaced repetition** — concepts you're forgetting come back at the right time
- **Feynman technique** — sometimes it asks YOU to explain things
- **Interleaving** — tests mix topics instead of going chapter by chapter
- **Pomodoro breaks** — it nudges you to take breaks at your chosen interval
- **Streak tracking** — consecutive study days unlock new companion behaviors

These extras are available, but they are off by default so studying stays clear:
first learn the material, then practice when you're ready. If you want the extra
techniques later, say "edit profile" and turn on the ones you want.
