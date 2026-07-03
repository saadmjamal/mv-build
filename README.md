# mv-build

**A multi-vendor build-and-verify workflow for [Claude Code](https://docs.claude.com/en/docs/claude-code).**

A strong model writes the *work order*. A builder implements strictly to it. Independent
reviewers — a second Claude lens plus optional cross-vendor **GPT-5.x** and **Grok** seats —
hunt for defects with *coverage, not conservatism*. Then the strong model comes back to
arbitrate every finding, apply a taste pass, and rewrite the final deliverable in its own voice.

The idea in one line: **concentrate frontier-model judgment at the decision points, and let
cheaper models do the execution.**

```
Scout ──▶ Frame ──▶ Build ──▶ Verify ──▶ Judge
(map)    (work     (to the   (3 seats,   (arbitrate +
         order)    order,    coverage)   taste + final
                   escal.                 voice + fix)
                   valve)
```

---

## Why it's shaped this way

Most "agent builds a thing" setups do one of two things, and both leave quality on the table:

- **Build, then judge at the very end.** By the time a reviewer sees the work, the frame is
  already baked in. If the *interpretation* was wrong — the agent solved the wrong problem, or
  built three abstractions where one would do — a late reviewer is fighting sunk cost. It can
  file the bug, but the cheap fix (a better work order) is long gone. You can't review your way
  out of a wrong frame.
- **One model does everything.** No independent check. A model reviewing its own diff shares its
  own blind spots — it tends to re-confirm the assumptions it just made.

mv-build puts the expensive thinking where it changes outcomes:

| Decision point | Who owns it | Why |
| --- | --- | --- |
| **Frame** — what "done" means | strongest model | A crisp work order (interpretation, non-goals, invariants, numbered acceptance criteria) is the single highest-leverage artifact. Get this right and everything downstream is execution. |
| **Escalation rulings** | strongest model | When the builder hits a decision the work order didn't settle *and it changes system shape*, it stops and asks rather than guessing. The framer rules in the spirit of the order. |
| **Taste judgment** | strongest model | "Would I have built it this shape?" A materially simpler design isn't a nit — it's a block. Sunk cost is irrelevant. |
| **Final voice** | strongest model | The user-facing deliverable is rewritten by the judge so it reads as *theirs*, not as approved-someone-else's. |
| Scouting, building, seat operation | cheaper / execution models | High-volume, lower-judgment work. |

### Coverage → filter: the review insight

There's a subtle failure mode in modern review prompts. Anthropic's own model guidance
([prompt engineering docs](https://docs.claude.com/en/docs/build-with-claude/prompt-engineering/overview))
notes that recent models follow instructions *more* literally than older ones. So when a review
prompt says "only report high-severity issues," "be conservative," or "don't nitpick," the model
obeys — **precision rises, but recall falls.** It silently under-reports.

The fix is a two-stage shape, and mv-build is built on it:

1. **Finders optimize for coverage.** Every reviewer is told to report *every* defect it sees,
   including low-severity ones, with no self-filtering — "a separate step will filter."
2. **The judge is the filter.** It re-verifies each finding against the current code, kills false
   positives, dedups, ranks, and decides what actually matters.

Ask one model to find *and* filter in a single pass and you get neither well. Split them and you
get both.

### Cross-vendor diversity: why more than one vendor

Redundancy (two runs of the same model) catches flaky mistakes. **Diversity** (different vendors,
different training, different framings) catches *blind spots*.

This was calibrated with a known-defect diff — a change where the ground-truth bug was already
known from a prior fix, used as an answer key. Fed the same diff, three independent vendors each
found the planted defect *through different framings*, and one vendor surfaced real defects the
others missed entirely. That's the whole argument for the extra seat: the marginal reviewer isn't
redundant when it fails differently from the others.

The seats are **optional and degrade gracefully.** With only Claude, the second reviewer still
runs as an independent pass at a different effort, so a real cross-check survives. Add a vendor and
you add a genuinely different lens.

---

## OAuth beats API keys (for individuals and small teams)

**The installer defaults to subscription OAuth and only falls back to API keys by choice.** This
is deliberate, and it's the single biggest cost lever in the whole design.

- **Claude Max / Pro** and **ChatGPT Plus / Pro** subscriptions include usage that the CLIs
  (`claude`, `codex`) tap directly via a browser OAuth login. Every workflow call runs against
  **quota you already pay for** — the marginal cost of a build-verify run is effectively **$0**.
- **API keys are metered per token.** Same models, but now every scout, every reviewer, every
  judge pass shows up on an invoice. For a workflow that deliberately fans out to several models,
  that adds up fast.

So the money math is simple: if you already pay for the subscriptions, OAuth makes mv-build free
to run. API keys turn the same workflow into a per-token bill.

The operational benefits are just as real:

- **No key files to leak.** There's no long-lived secret sitting in a dotfile, an env export, or a
  CI variable waiting to be committed by accident.
- **Revocable sessions.** Sign out and every device that used that session is cut off.
- **Per-device login.** Each machine authenticates itself; you're not copying one key everywhere.

You can still use API keys when you want to (headless CI without a browser, service accounts,
metered billing you actually want). The installer supports `--api-key` and reads
`ANTHROPIC_API_KEY` from the environment. **It never stores a key** — keys live in your
environment or keychain; the config records only a mode flag.

| | Subscription OAuth (default) | API key |
| --- | --- | --- |
| Cost per run | $0 marginal (uses plan quota) | metered per token |
| Secret on disk | none | key in env/keychain |
| Revocation | sign out the session | rotate the key |
| Best for | individuals, small teams, laptops | headless CI, service accounts |

---

## Cross-vendor seats (and the wedge-proof codex rules)

Three review seats run in parallel against the acceptance criteria:

1. **Primary Claude reviewer** — always on. Reads the diff, runs the tests, reports everything.
2. **Second lens** — the **GPT-5.x (codex)** seat if configured; otherwise an independent Claude
   pass at a *different* effort. Cross-checking survives with one vendor.
3. **Grok seat** — optional second review voice via the xAI API. Skipped cleanly when unconfigured.

The codex seat earned a reputation for "wedging" (hanging until killed). Root cause: it wasn't
hanging — it was being **killed at too-short a timeout** while still streaming a long reasoning
pass. These rules make it never wedge, and they're baked into the workflow:

- **Always `codex exec`** (non-interactive), **never the interactive TUI** in automation.
- **Always `--sandbox read-only`**, prompt in via a file, output to a file. Reviewers don't write.
- **Right-size the timeout by task shape:**

  | Task shape | Effort | Timeout |
  | --- | --- | --- |
  | compose / extract (small input, narrow ask) | — | 90–120s |
  | broad review / synthesis | `high` | ~240s |
  | broad review / synthesis | `xhigh` | 420–600s |

- **Effort ladder:** `high` is the review sweet spot — it lands the same core findings as `xhigh`
  in a fraction of the wall-clock. Reserve `xhigh` for hard-but-narrow work.
- **Retry once, then degrade.** On a non-zero exit, retry once; then proceed without the seat and
  say so. Never block the pipeline on one vendor.
- **Bound the input** (< 32KB per call); split bigger work.

Grok is wired as a **review / classification voice** — not for strict extraction (it under-performs
there) and not for live web facts (feed it pre-fetched context instead).

---

## Quickstart

**One-liner (uses your existing subscriptions via OAuth):**

```sh
curl -fsSL https://raw.githubusercontent.com/saadmjamal/mv-build/main/install.sh | sh
```

**Or clone and run:**

```sh
git clone https://github.com/saadmjamal/mv-build.git
cd mv-build
./install.sh
```

The installer:

1. Finds the `claude` CLI (and prints the official install command if it's missing).
2. Probes auth with a trivial `claude -p "ok" --model claude-haiku-4-5` call. If it fails, it tells
   you *exactly* what to do — `claude` then `/login` for subscription OAuth, or export
   `ANTHROPIC_API_KEY` and re-run with `--api-key`.
3. Detects the `codex` CLI (ChatGPT subscription OAuth via `codex login`) and offers to wire it.
4. Asks whether to enable the Grok seat (xAI API key) or skip it.
5. Writes `~/.claude/mv-build.config.json` and installs the workflow to `~/.claude/workflows/`.

**Non-interactive / CI:**

```sh
./install.sh --non-interactive --codex=auto --grok=none      # OAuth, codex if present, no grok
./install.sh --non-interactive --api-key --skip-probe        # CI with ANTHROPIC_API_KEY, no probe
```

Run `./install.sh --help` for the full flag list. Re-running is safe — it's idempotent.

---

## Usage

From a Claude Code session, invoke the workflow:

```js
Workflow({ name: "mv-build", args: { task: "Describe the build or fix here" } })
```

With more context, or in review-only mode:

```js
Workflow({ name: "mv-build", args: {
  task: "Fix the off-by-one in the pagination cursor in api/list.ts",
  context: "Repro: page 2 skips the first row. Tests in api/list.test.ts.",
  mode: "build"     // or "review" to skip Build and review existing work
}})
```

**Args:**

| Arg | Type | Default | Meaning |
| --- | --- | --- | --- |
| `task` | string | *(required)* | What to build / fix / review. |
| `context` | string | `(none)` | Repro steps, links, constraints — anything the framer should know. |
| `mode` | `"build"` \| `"review"` | `"build"` | `review` skips the Build phase and reviews existing work. |
| `outdir` | string | `~/.claude/mv-build/runs/latest` | Where run artifacts are written. |

Each run leaves an audit trail under `outdir`: `scout_map.md`, `work_order.md`, `build_report.md`,
`verify_*.md`, and `judge_verdict.md`. Durable lessons accumulate in
`~/.claude/mv-build/lessons.md` and are read back on the next run's Frame phase.

### The phases

| Phase | Model | What happens |
| --- | --- | --- |
| **Scout** | sonnet | Read-only map of everything the task touches: files, current behavior, tests, run/verify commands, and anything with irreversible side effects. |
| **Frame** | opus¹ | Writes the work order: interpretation, the shape, non-goals, invariants, **numbered acceptance criteria**, a verification plan, and predicted failure modes. |
| **Build** | opus | Implements *to the work order*. If it hits a shape-changing decision the order didn't settle, it uses the **escalation valve** — stops and asks; the framer rules once. |
| **Verify** | 3 seats | Primary Claude reviewer + second lens (codex or fallback Claude) + optional Grok. Coverage, no self-filtering. |
| **Judge** | opus¹ | Arbitrate every finding, taste pass, apply small fixes, **rewrite the deliverable in its own voice**, append lessons. One bounded remediation round if fixable. |

¹ Defaults to `opus`. If your Claude Code session runs on **Fable**, set `FRAME_MODEL` /
`JUDGE_MODEL` to `'fable'` at the top of `mv-build.js` — that's where extra reasoning pays off most.

---

## Configuration

`~/.claude/mv-build.config.json`, written by the installer:

```json
{
  "version": 1,
  "claude_cli": "claude",
  "auth_mode": "oauth",
  "codex_cli": "codex",
  "grok": { "mode": "none" }
}
```

- `codex_cli` — the codex CLI name/path, or `""` to disable the codex seat.
- `grok.mode` — `"xai_api_key"` to enable the Grok seat (reads `XAI_API_KEY` at runtime), or
  `"none"` to disable it.
- **No keys are ever stored here.** Keys stay in your environment / keychain.

---

## FAQ

**What does it cost to run?**
If you're on Claude Max/Pro (and, for the codex seat, ChatGPT Plus/Pro) and installed with OAuth,
the marginal cost of a run is effectively **$0** — it draws on quota you already pay for. With API
keys you pay metered per-token rates for every phase.

**What if I only have Claude — no codex, no Grok?**
It works fully. The primary Claude reviewer always runs, and the second-lens seat falls back to an
independent Claude pass at a different effort, so you still get a real cross-check plus the
frame/build/judge structure. Add vendors later by re-running the installer.

**What's the security posture?**
The workflow's reviewers run **read-only** (codex is invoked with `--sandbox read-only`). The
installer **never writes a key to disk** — auth is OAuth sessions or environment variables you
control. Anything with irreversible or external side effects (deploys, publishes, message sends,
payments, destructive migrations) is a hard boundary in the work order and is **never
auto-executed** regardless of the verdict — that stays a human decision.

**Does it need a specific model version?**
No. It uses Claude Code's model aliases (`opus`, `sonnet`, `haiku`) so it tracks whatever your CLI
resolves them to. Fable users can opt the frame/judge seats up to `'fable'`.

**Can I use it just as a reviewer?**
Yes — `mode: "review"` skips the Build phase and runs the cross-vendor review + judge against
existing work.

---

## How it's built

`mv-build.js` does **no I/O itself** — every file read/write and every CLI seat is delegated to an
agent, which is how the Claude Code workflow runtime is meant to work. Seat resolution lives in the
agent prompts + the installer's config, so the orchestration stays portable and vendor-agnostic.

- `workflows/mv-build.js` — the workflow.
- `install.sh` — POSIX-safe, idempotent installer.
- `examples/` — a worked example.

---

## License

MIT © Saad Jamal. See [LICENSE](LICENSE).
