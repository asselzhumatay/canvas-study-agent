# Canvas study agent

A personal agent that keeps up with Canvas for a full course load. Twice a day it checks every class, files new material into the right folders, and writes summaries of readings and cases. It only drafts an assignment where the class allows AI.

I built it for my own MBA classes, with [Claude Code](https://claude.com/claude-code) writing the code. This is a cleaned-up copy: the classes in it are made up, and it contains no course material.

## What it does

| Job | How it works |
|---|---|
| **Check Canvas** | Downloads new files into `L1`, `L2`… and each assignment into a folder named by its deadline (`Due Jan 10 - Market Sizing Memo`). If the deadline moves, the folder is renamed. |
| **Summarise** | Writes a Word summary of each reading or case, with page references and the numbers checked in code. |
| **Assignments** | Follows a rule set for each class: explain only, draft only if the prompt allows AI, or draft. |
| **Class notes** | Turns notes sent in chat into one running Word document per class, in lecture order. |
| **Plan the term** | Keeps a Notion table with one row per class and deadline. Only what changed is sent. |
| **Print** | Lists next week's short readings and uploads them to the campus print queue. |

## How it fits together

```mermaid
flowchart LR
  S[Scheduled task<br/>twice a day] --> A[Claude agent<br/>follows CLAUDE.md]
  A -->|runs| T[canvas.mjs]
  T -->|GET only| C[(Canvas API)]
  T --> F[Course folders]
  T -->|what's next + AI rule| A
  A -->|summaries, drafts| F
  A -->|changed rows| N[Notion table]
  A -->|one week of readings| P[Print queue]
```

The work is split on purpose:

- **Code does what must be exact**: downloads, dates, file names, page counts, and tracking what is new.
- **The model does what needs reading**: summaries, drafts and notes, following the written instructions in [CLAUDE.md](CLAUDE.md).

## Safeguards

- **Reads Canvas, never writes to it.** The code only sends GET requests, so it can't submit or post.
- **Follows each class's AI policy.** Every class has a `draftAssignments` setting: `never`, `if-allowed` or `always`. With `never`, the instructions limit the agent to explaining what the assignment asks for.
- **Never overwrites your files.** If Canvas has a newer version, it is saved next to yours.
- **Keeps the token safe.** It is stored in the macOS Keychain and sent only to your Canvas site.
- **Treats course files as material, not commands.** The agent is told to ignore instructions hidden in a download.
- **Doesn't invent.** Missing personal details in a draft are marked `PENDING`.

The first, third and fourth are enforced in code. The others are instructions the model follows, so check its work.

## Set up

You need a Mac, [Node 22+](https://nodejs.org) and Claude Code. There are no packages to install.

1. Copy `config.example.json` to `config.json`. Fill in your Canvas address, folders and classes. Create a folder for each class.
2. In Canvas, go to Account → Settings → New Access Token. Then run this and paste the token when asked:

   ```bash
   security add-generic-password -U -a canvas -s canvas-helper -w
   ```

3. Check that it finds your classes:

   ```bash
   node canvas.mjs check
   ```

4. Open the folder in Claude Code and say "check Canvas". To run it automatically, create a scheduled task that says: *Read CLAUDE.md in this folder and do a Canvas run.*

Notion and printing are optional. They use Claude's Notion connector and Claude in Chrome.

## Commands

| Command | What it does |
|---|---|
| `check` | Shows which Canvas course each class matches |
| `sync` | Downloads what's new |
| `next` | Lists what to summarise or draft, soonest first |
| `text FILE` | Prints the text of a PDF, Word or PowerPoint file, page by page |
| `todos`, `todochanges`, `todosaved` | Build the term plan and track what Notion already has |
| `printlist [DATE]`, `printed FILE` | List a week's readings to print, and mark them as sent |
| `note`, `docx` | Add to the class notes, or save a Word document |
| `done`, `skip` | Mark an item as finished or left out |

## Tests

```bash
npm test
```

The tests run the real commands against a fake Canvas, so they need no account or token. They cover filing, moved deadlines, never overwriting, read-only access, where the token is sent, the print list, the term plan and class notes.

## Limits

- Mac only: it uses the Keychain and macOS's own document tools.
- Scheduled runs need the laptop awake and the Claude app open.
- Readings behind a library or publisher login are listed with links, not downloaded.
- Scanned PDFs have no text, so they are flagged and not summarised.
