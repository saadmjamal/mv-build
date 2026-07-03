# Worked example — fix a subtle bug in a bash script

`sum_column.sh` sums the first whitespace-delimited column of a file. It's clean, idiomatic, and
`sh -n` passes without a warning. It also has **one subtle defect** — the kind a quick read and a
happy-path test both miss.

## The bug

```sh
while IFS= read -r line; do
  ...
done < "$file"
```

`read` returns non-zero when it reaches EOF **without** a trailing newline — so the loop body never
runs for the final line. If the input file's last line has no trailing `\n`, that line is silently
dropped.

```sh
printf '10 apples\n20 oranges\n5 pears\n' > with_nl.txt      # trailing newline
printf '10 apples\n20 oranges\n5 pears'   > without_nl.txt   # NO trailing newline

./sum_column.sh with_nl.txt      # 35  ✅
./sum_column.sh without_nl.txt   # 30  ❌  (dropped "5 pears")
```

The happy-path test passes. The bug only shows up on files without a trailing newline — which is
exactly the kind of input that shows up in production and not in the first test you write.

The fix is one token:

```sh
while IFS= read -r line || [ -n "$line" ]; do
```

## Running mv-build on it

From a Claude Code session with mv-build installed:

```js
Workflow({ name: "mv-build", args: {
  task: "Fix a subtle bug in examples/sum_column.sh — it drops the last line for some inputs.",
  context: "Repro: a file whose last line has no trailing newline sums short by that line.",
  mode: "build"
}})
```

## What each phase does with it

- **Scout** maps `sum_column.sh`, notes there's no test file, and records the run command.
- **Frame** writes the work order. The key move is in the **acceptance criteria** and the
  **verification plan**: "sums correctly whether or not the file ends in a newline," with the
  exact two-file repro above as the check. A wrong frame here — "add error handling" — would send
  the builder off in the wrong direction; the frame is where the real problem gets pinned down.
- **Build** applies the one-token fix (`|| [ -n "$line" ]`), adds the missing test for the
  no-trailing-newline case, and pastes the passing run into `build_report.md`.
- **Verify** runs three seats. Coverage-first, so they also surface adjacent notes (e.g. "no test
  covered the empty-file case") rather than only the headline bug.
- **Judge** re-verifies the fix against the two repro files, confirms nothing regressed, applies
  any small cleanups itself, and writes the final summary in its own voice.

The point of the example isn't that a one-token fix needs five phases. It's that the **frame** —
"correct for inputs with *and without* a trailing newline" — is what turns a vague "fix the bug"
into a checkable definition of done, and the **cross-vendor verify** is what catches the adjacent
gap a single reviewer glosses over.
