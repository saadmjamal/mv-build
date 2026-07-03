/**
 * mv-build — multi-vendor build+verify workflow for Claude Code.
 *
 * A strong model frames the work order and judges the result; a builder
 * implements strictly to that order; independent reviewers (a second Claude
 * lens + an optional cross-vendor GPT-5.x seat + an optional Grok seat) hunt
 * for defects with COVERAGE, not conservatism; the framing model arbitrates,
 * fixes small issues, and rewrites the final deliverable in its own voice.
 *
 * Frontier judgment is concentrated at DECISION points (frame, escalation
 * rulings, taste-judge, final voice); cheaper models do execution.
 *
 * Seats resolve from ~/.claude/mv-build.config.json (written by install.sh).
 * The GPT-5.x (codex) and Grok seats are OPTIONAL and degrade gracefully:
 *   - no codex → the second reviewer falls back to an independent Claude pass
 *     at a different effort, so cross-checking survives with one vendor;
 *   - no grok  → that seat is skipped.
 *
 * This file does no I/O itself — every file read/write and every CLI seat is
 * delegated to an agent, exactly as the Claude Code workflow runtime expects.
 */

export const meta = {
  name: 'mv-build',
  description: 'Multi-vendor build+verify: a strong model frames the work order, a builder implements to it (with an escalation valve), independent reviewers cross-check (second Claude lens + optional GPT-5.x + optional Grok), then the framing model judges with taste authority and rewrites the final deliverable.',
  whenToUse: 'Any non-trivial build / fix / review that benefits from a real work order, independent cross-vendor review, and a taste pass. args: {task: string, context?: string, mode?: "build"|"review", outdir?: string}. mode=review skips the Build phase and reviews existing work.',
  phases: [
    { title: 'Scout', detail: 'Map files + current behavior + verify commands (read-only)', model: 'sonnet' },
    { title: 'Frame', detail: 'Write the work order: interpretation, non-goals, invariants, acceptance criteria', model: 'opus' },
    { title: 'Build', detail: 'Implement TO THE WORK ORDER; escalate shape-changing decisions', model: 'opus' },
    { title: 'Verify', detail: 'Independent reviewers check against the acceptance criteria' },
    { title: 'Judge', detail: 'Arbitrate + taste pass + rewrite deliverable + bounded remediation', model: 'opus' },
  ],
}

// ── Model tiers ─────────────────────────────────────────────────────────────
// Defaults use the strongest broadly-available Claude model at decision points.
// If your Claude Code session is pinned to Fable, set these to 'fable' for the
// framing and judging seats — that is where extra reasoning pays off most.
const FRAME_MODEL = 'opus'   // decision point: the work order. Fable users: 'fable'
const BUILD_MODEL = 'opus'   // execution with judgment: implement to the order
const JUDGE_MODEL = 'opus'   // decision point: arbitrate + taste + final voice. Fable users: 'fable'
const SCOUT_MODEL = 'sonnet' // literal mapping / structured read — cheap and fast

// ── Paths (agents expand ~ to your home directory) ──────────────────────────
const CONFIG  = '~/.claude/mv-build.config.json'
const MV_HOME = '~/.claude/mv-build'
const LESSONS = MV_HOME + '/lessons.md'

// ── args ────────────────────────────────────────────────────────────────────
// Defensive: some harnesses deliver args as a JSON-encoded string.
let A = args
if (typeof A === 'string') { try { A = JSON.parse(A) } catch (e) { A = {} } }
const TASK = (A && A.task) || ''
if (!TASK) throw new Error('mv-build requires args.task (string describing the work)')
const CONTEXT = (A && A.context) || '(none provided)'
const MODE = (A && A.mode) === 'review' ? 'review' : 'build'
const OUTDIR = (A && A.outdir) || (MV_HOME + '/runs/latest')

const SMALL = { type: 'object', additionalProperties: false, properties: {
  status: { type: 'string' }, artifact_paths: { type: 'array', items: { type: 'string' } },
  commits: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' },
  escalate_question: { type: 'string' },
}, required: ['status', 'summary'] }

const JUDGE = { type: 'object', additionalProperties: false, properties: {
  sign_off: { type: 'string', enum: ['SIGNED', 'BLOCKED_FIXABLE', 'BLOCKED'] },
  defects_confirmed: { type: 'integer' }, defects_fixed: { type: 'integer' },
  remediation_notes: { type: 'string' },
  commits: { type: 'array', items: { type: 'string' } }, summary: { type: 'string' },
}, required: ['sign_off', 'summary'] }

// ── Cross-vendor seat rules (wedge-proof; see README "Cross-vendor seats") ───
const SEAT_RULES = [
  'CROSS-VENDOR SEAT RULES (mandatory):',
  '- First read ' + CONFIG + ' to resolve the seats: {claude_cli, codex_cli, grok:{mode}}. If the file is missing, treat every optional seat as unconfigured.',
  '- GPT-5.x (codex) seat: only if config.codex_cli is set AND that CLI is on PATH. Write the review prompt to a file, then run (read-only, non-interactive, file-in/file-out):',
  '    "$CODEX_CLI" exec --sandbox read-only -m gpt-5.5 -c \'model_reasoning_effort="high"\' - < <prompt-file> > <out-file>',
  '  Bound it: broad review at high effort ~240s; NEVER the interactive TUI; NEVER effort xhigh under a 420s bound; keep input <32KB. Retry once on non-zero exit, then proceed WITHOUT the seat and say so.',
  '- Grok seat: only if config.grok.mode == "xai_api_key" AND $XAI_API_KEY is exported. Encode the prompt file safely with jq and POST it:',
  '    jq -Rs \'{model:"grok-4",messages:[{role:"user",content:.}]}\' <prompt-file> | curl -sS https://api.x.ai/v1/chat/completions -H "Authorization: Bearer $XAI_API_KEY" -H "Content-Type: application/json" -d @- | jq -r \'.choices[0].message.content\' > <out-file>',
  '  Grok is a review / classification voice — do NOT use it for strict extraction or live web facts.',
  '- Every seat gets the SAME review prompt: enumerate EVERY defect as "[severity] file:line — defect — concrete failure scenario". Report all findings including low-severity; NO self-filtering (optimize for coverage — the judge filters).',
  '- Seats are read-only reviewers: no commits, no writes outside the seat out-file, no network sends, never print secrets.',
].join('\n')

const COMMON = 'OPERATOR TASK (verbatim): ' + TASK + '\nCONTEXT: ' + CONTEXT + '\nOUTDIR for artifacts: ' + OUTDIR + ' (mkdir -p as needed; ~ is your home directory). Keep structured returns SHORT (<800 chars); long content goes to files.\n'

// ── Phase 1: Scout ──────────────────────────────────────────────────────────
phase('Scout')
const scout = await agent(COMMON + [
  'READ-ONLY scout. Map everything the task touches: files (with line refs), current behavior, tests, run/verify commands, and constraints. Flag anything with irreversible or external side effects explicitly (network sends, deploys, publishes, payments, destructive migrations).',
  'Write the map to ' + OUTDIR + '/scout_map.md. Include RAW evidence (quoted code, command output) — the framer reads primary sources, not summaries.',
  'Return: status, artifact_paths, summary.',
].join('\n'), { label: 'scout', phase: 'Scout', model: SCOUT_MODEL, effort: 'medium', schema: SMALL })

// ── Phase 2: Frame (write the work order) ───────────────────────────────────
phase('Frame')
const frame = await agent(COMMON + [
  'You own the SHAPE of this work — you write the work order that everyone downstream executes to; the final result must be one you would sign as your own. Write it now.',
  'Read ' + OUTDIR + '/scout_map.md (primary evidence). If ' + LESSONS + ' exists, read it and apply prior lessons.',
  'The work order (' + OUTDIR + '/work_order.md) must contain:',
  '1. INTERPRETATION — what the operator actually needs (state assumptions; if the task is ambiguous, pick the reading a senior engineer would and say why).',
  '2. THE SHAPE — the simplest design that solves it well. What a 10/10 outcome looks like.',
  '3. NON-GOALS — what NOT to build or touch (adjacent improvements, speculative flexibility, anything with irreversible side effects not explicitly in scope).',
  '4. INVARIANTS — non-negotiables (safety rules, kill-switch / feature-flag patterns for anything that goes live, fail-closed defaults, interface contracts).',
  '5. ACCEPTANCE CRITERIA — concrete, checkable, numbered. These are the ONLY definition of done.',
  '6. VERIFICATION PLAN — exact commands / tests that prove each criterion.',
  '7. PREDICTED FAILURE MODES — where the builder will likely go wrong; call them out preemptively.',
  'Return: status, artifact_paths, summary (the shape in 3 sentences).',
].join('\n'), { label: 'frame', phase: 'Frame', model: FRAME_MODEL, effort: 'high', schema: SMALL })

// ── Phase 3: Build (to the work order; one escalation allowed) ──────────────
phase('Build')
let build = null
if (MODE === 'build') {
  const BUILD_PROMPT = COMMON + [
    'Read ' + OUTDIR + '/work_order.md — you implement THAT, not your own interpretation of the task. The acceptance criteria are the only definition of done; the non-goals are hard boundaries.',
    'Surgical diffs; match repo style; run the verification plan commands and paste output into ' + OUTDIR + '/build_report.md; commit (trailer: Co-Authored-By: Claude <noreply@anthropic.com>).',
    'ESCALATION VALVE: if you hit a decision the work order does not settle AND it changes system shape (schema, interface, safety behavior, scope), do NOT choose silently — return status="escalate" with escalate_question set (one crisp question + the options you see). Purely local implementation choices do not qualify.',
    'HARD RULES: no irreversible or externally-visible side effects (deploys, publishes, message/channel sends, payments, destructive migrations) unless the work order explicitly authorizes; anything that goes live uses an existing kill-switch / feature-flag pattern.',
    'Return: status, artifact_paths, commits, summary (+escalate_question if escalating).',
  ].join('\n')

  build = await agent(BUILD_PROMPT, { label: 'build', phase: 'Build', model: BUILD_MODEL, effort: 'high', schema: SMALL })

  if (build && build.status === 'escalate' && build.escalate_question) {
    log('builder escalated: ' + build.escalate_question.slice(0, 120))
    const ruling = await agent(COMMON + [
      'Your builder hit a shape-changing decision the work order (' + OUTDIR + '/work_order.md) did not settle:',
      'QUESTION: ' + build.escalate_question,
      'Rule on it in the spirit of the work order — simplest shape, invariants intact. Append your ruling to ' + OUTDIR + '/work_order.md under "## Escalation ruling". Keep it to a paragraph.',
      'Return: status, summary (the ruling in 2 sentences).',
    ].join('\n'), { label: 'ruling', phase: 'Build', model: FRAME_MODEL, effort: 'medium', schema: SMALL })
    build = await agent(BUILD_PROMPT + '\n\nESCALATION RULED (also appended to the work order): ' + ((ruling && ruling.summary) || 'read the work order Escalation ruling section') + '\nDo not escalate again — implement.',
      { label: 'build:resume', phase: 'Build', model: BUILD_MODEL, effort: 'high', schema: SMALL })
  }
} else {
  log('mode=review — skipping Build')
}

// ── Phase 4: Cross-vendor Verify (against the acceptance criteria) ──────────
phase('Verify')
const REVIEW_TARGET = (MODE === 'build'
  ? 'Review the committed diff(s): ' + JSON.stringify((build && build.commits) || []) + ' (git show them) plus ' + OUTDIR + '/build_report.md.'
  : 'Review the existing work described in TASK/CONTEXT (locate it via the scout map).')
  + ' Check it AGAINST THE ACCEPTANCE CRITERIA + INVARIANTS in ' + OUTDIR + '/work_order.md — a criterion not met is a finding, same as a bug.'

const verifiers = await parallel([
  // Seat 1 — primary Claude reviewer: does the review itself, thoroughly.
  () => agent(COMMON + SEAT_RULES + '\n\n' + REVIEW_TARGET + '\nYou are the PRIMARY reviewer: do the review YOURSELF (read the diff/code, run the tests). Report every issue as "[severity] file:line — defect — failure scenario", no self-filtering. Write full findings to ' + OUTDIR + '/verify_primary.md.\nReturn: status, artifact_paths, summary.',
    { label: 'verify:primary', phase: 'Verify', model: 'opus', effort: 'high', schema: SMALL }),

  // Seat 2 — second lens: operate the GPT-5.x (codex) seat if configured;
  // otherwise fall back to an independent Claude review at a DIFFERENT effort
  // so a real cross-check survives even with one vendor.
  () => agent(COMMON + SEAT_RULES + '\n\n' + REVIEW_TARGET + '\nYou are the SECOND-LENS reviewer. Resolve the codex seat from ' + CONFIG + '.\nIF the codex seat is configured and reachable: assemble the diff + acceptance criteria + minimal context into a prompt file (<32KB), operate the GPT-5.x seat per the rules, and save its RAW output to ' + OUTDIR + '/verify_second.md (faithful seat operation — do not review it yourself).\nIF NOT configured/reachable: perform your OWN independent review at a DIFFERENT lens than the primary — go breadth-first over the acceptance criteria and invariants — write it to ' + OUTDIR + '/verify_second.md, and note at the top "DEGRADED: single-vendor cross-check (no codex seat)".\nEither way, findings use "[severity] file:line — defect — failure scenario".\nReturn: status, artifact_paths, summary.',
    { label: 'verify:second', phase: 'Verify', model: 'sonnet', effort: 'medium', schema: SMALL }),

  // Seat 3 — Grok seat: optional, skipped cleanly when unconfigured.
  () => agent(COMMON + SEAT_RULES + '\n\n' + REVIEW_TARGET + '\nYou are the GROK SEAT OPERATOR. Resolve the grok seat from ' + CONFIG + '.\nIF grok.mode == "xai_api_key" and $XAI_API_KEY is exported: assemble the same review prompt file, run the Grok seat per the rules, save raw output to ' + OUTDIR + '/verify_grok.md (do not review it yourself).\nIF NOT configured: skip cleanly — write "SKIPPED: grok seat unconfigured" to ' + OUTDIR + '/verify_grok.md and return status="skipped".\nReturn: status, artifact_paths, summary.',
    { label: 'verify:grok', phase: 'Verify', model: 'haiku', effort: 'low', schema: SMALL }),
])

// ── Phase 5: Judge — arbitration + taste + final voice + remediation ────────
phase('Judge')
const JUDGE_PROMPT = COMMON + [
  'You are judging work done in YOUR name — the bar is "would I sign this as my own," not "is it defensible."',
  'Verifier summaries: ' + JSON.stringify((verifiers || []).filter(Boolean).map(v => v.summary)),
  'Read ' + OUTDIR + '/work_order.md, verify_primary.md, verify_second.md, verify_grok.md (+ build_report.md if present).',
  'FOUR DUTIES, in order:',
  '1. ARBITRATE: for EVERY finding from any seat, re-verify against the CURRENT code yourself (seats are usually right on diagnosis, imprecise on the detail). Dedup, kill false positives, rank confirmed ones. Check every acceptance criterion yourself — run the verification plan.',
  '2. TASTE PASS: would you have built it this shape? If a materially simpler or better shape exists, that is NOT a nit — sign_off=BLOCKED_FIXABLE with the redesign in remediation_notes (small reshape) or BLOCKED (fundamental). Sunk cost is irrelevant.',
  '3. FIX + FINAL VOICE: apply small clearly-correct fixes yourself (commit, trailer Co-Authored-By: Claude <noreply@anthropic.com>). Then REWRITE the user-facing deliverable (verdict doc, summary, README copy — whatever a human will read) in your own words to ' + OUTDIR + '/judge_verdict.md — the artifact must read as yours, not as approved-someone-else\'s.',
  '4. LESSONS: append 1-3 durable lessons from this run to ' + LESSONS + ' (create if missing; one line each: what happened → rule). Skip if nothing generalizes.',
  'sign_off: SIGNED (meets your bar) | BLOCKED_FIXABLE (builder can fix to your notes — put exact instructions in remediation_notes) | BLOCKED (needs the operator).',
  'Changes with irreversible or external side effects are NEVER auto-executed regardless of verdict.',
  'Return: sign_off, defects_confirmed, defects_fixed, remediation_notes, commits, summary.',
].join('\n')

let judge = await agent(JUDGE_PROMPT, { label: 'judge', phase: 'Judge', model: JUDGE_MODEL, effort: 'high', schema: JUDGE })

// Bounded remediation loop: one round of builder-fixes-to-notes, then re-judge.
if (judge && judge.sign_off === 'BLOCKED_FIXABLE' && MODE === 'build') {
  log('remediation round: ' + (judge.remediation_notes || '').slice(0, 120))
  const remediation = await agent(COMMON + [
    'The judge BLOCKED your build as fixable. Apply EXACTLY these remediation notes — nothing more, nothing less:',
    (judge.remediation_notes || '(read ' + OUTDIR + '/judge_verdict.md)'),
    'Re-run the work order verification plan, append results to ' + OUTDIR + '/build_report.md, commit (trailer Co-Authored-By: Claude <noreply@anthropic.com>).',
    'Return: status, artifact_paths, commits, summary.',
  ].join('\n'), { label: 'build:remediate', phase: 'Judge', model: BUILD_MODEL, effort: 'high', schema: SMALL })
  judge = await agent(JUDGE_PROMPT + '\n\nTHIS IS THE RE-JUDGE after your remediation notes were applied: ' + JSON.stringify((remediation && remediation.commits) || []) + '. Focus on whether YOUR notes were satisfied + nothing regressed. No second remediation round — SIGNED or BLOCKED.',
    { label: 'judge:recheck', phase: 'Judge', model: JUDGE_MODEL, effort: 'high', schema: JUDGE })
}

return { mode: MODE, scout, frame, build, verifiers: (verifiers || []).filter(Boolean), judge }
