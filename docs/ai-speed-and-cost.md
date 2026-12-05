# AI speed and cost: instant answer chips, cheaper background work, and the $20 plan

Status: partly built, 6 Dec 2026 (branch `ai-speed`; see "Build status" below). Builds on `docs/answer-chips.md` (chips
v1) and `docs/m1-design.md` (Automatic AI). Where this document and those disagree, this one is
the newer decision and those sections are to be updated by the build.

Evidence used: the read-only profile of the ⇧S path (code reading, a fake-provider probe, the
owner's local spend log; no live AI calls), and the Claude API reference for model rules and
prices. Every number marked **(est)** is an estimate that the owner-run probe in §7.4 must
confirm before the matching default ships. Numbers without the mark were measured in the spend
log or the probe.

## Build status

Built (fake provider, recorded fixtures, local token estimates; no live calls):

- §3.2 thinking per job (`provider::Thinking::for_job`, `anthropic::thinking_param`). Off for the
  automatic line and category, translate and edit; off for chips and the judge **only on a
  fast-tier (Haiku) model** — on Sonnet they keep adaptive thinking until the live eval (§3.4
  gate 1) has measured them without it. `max_tokens` = the job's budget when thinking is really
  off, else budget + 16,000 (`anthropic::job_max_tokens`; an unused cap costs nothing, a tight one
  clips a hard draft).
- §3.3 chips cache layout: when chips and chip drafts use the same model, the thread and memory
  breakpoints as before (a pick or a prepared reply reads them; `ai.chips.prepare` does not
  matter); on different models the rules go in a cached second system block and nothing else is
  written. §4.3: the automatic line and category cache their system block only when it is at least
  512 tokens (shorter prefixes are never cached).
- §2.3 heads-first schema (`language`, `n_asks`, `heads`, `no_reply`, `asks`, `plans`; the old
  shape still parses), `chips::stream::Partial` (also reads `language` before the heads),
  head-level validation (`chips::head_chip`; a head whose `needs_kind` is not "none" asks a local
  question until its plan lands), the `ai:chip` event, painting rules (nothing on a risk-flagged
  thread; from the first agreeing head nothing more is painted until a head that holds back has
  arrived), slot stability (`chips::stabilize`: a dropped approving chip's slot takes another chip
  or a local "Hold for now", so no later digit moves), the stored set in the validated (learned)
  order (`chips::validated_order`; the open view keeps the painted order, `keepSlots` in the UI),
  a current lite set upgraded in place, a pick before the plan drafting with `plan: true` in the
  reply's language and with the avoided phrases.
- §2.2 ⇧S joins a running call (`Runtime.running`), including a background (`ai.chips.auto`) call,
  whose heads are recorded and sent to the joiner (never to the background sink); the entry stays
  until the set is stored; a cancel removes it and tells joiners. ⇧S with a current full set on
  screen sends nothing (UI).
- §6 `recommended.rs`, `ai.modelPreset`, new-setup adoption with the new queue caps, existing
  setups marked `custom` on first read, Settings › AI › Per job › Use recommended models (Undo /
  `Z` right after), "Use my default model" to turn it off, choosing a default Model turns it off
  too, palette command "Use recommended AI models".
- §4.1 `context::fit_line` (newest four in full, the newest keeping its start and end, stubs,
  open-ask promotion that falls back to a stub under the cap, repeated paragraphs dropped from the
  older copy, short links, 8,000 characters, `truncated` on any cut) in the automatic line;
  `line_eval`'s local, deterministic part (hard synthetic cases keep the gold ask, under the cap,
  stable); §4.2 per-script token estimate (self-calibration not built); §4.3 ask sources capped
  at 16k tokens.
- Bench: `reply.chips_stream_chunk`, `reply.chips_head_validate`, `ai.line_fit.heavy`
  (report-only).

Not built yet: §2.1 A1 (short-mail pre-filter, `ai.auto.scope`) and A2 (cap change), A3; §2.2
`ai.chips.onOpen`, focus-walk look-ahead and the offer line — **so this build is streaming only:
a cold ⇧S still starts the one call at the keypress** (on Sonnet, first chip about 1.5–2.5 s
(est); with "Use recommended models" chips run on Haiku, about 1 s (est)); §3.4 run-time
escalation, the per-model pick rate and the live eval (`chips_eval --live`); §3.5 connection
warm-up; §4.1 `line_eval`'s recorded part (needs the owner's run); §4.2 self-calibration; §5.5
strong-model budget and fast reply tier; §7.4 `chips_probe` — **the stream order on the real
providers is unverified**: if a provider does not stream structured output in schema order, the
labels arrive last and nothing is faster (nothing breaks). Open conflict for §6.3: `⌥↵` is already
the chip draft's "apply fix" key (`chipDraft.applyFix`), so the budget override needs another key.
OpenRouter requests get no thinking control.

## 0. Decisions in one page

1. **Chips are ready before ⇧S, or start painting within about a second of it.** Three layers,
   each with its own consent switch (§2): the background pass writes a full chip set for mail
   that needs you; opening such a conversation starts the call if none is stored; ⇧S on a cold
   conversation streams chips one at a time.
2. **Chips move to the fast model** (Haiku 5.5, effort low, thinking off) with a
   heads-first reply shape, so the first label needs about 40 output tokens instead of about
   1,000. Sonnet stays the writer. A local quality guard escalates a weak set once, in the
   background (§3.4).
3. **The automatic one-liner is not the cost problem.** The spend log says 5.4k tokens a
   request, not 55k, and $0.53 in total, three quarters of it from the days it ran on Sonnet.
   Its input is still about twice what it needs; §4.1 cuts it to about 2k tokens with a
   recorded check.
4. **Drafting on the strong model is the cost.** Under the recommended defaults Sonnet writing
   is 85 to 90% of a user's AI bill. The plan is feasible at $20 only with a daily
   strong-model budget and, after an eval, a fast tier for simple replies (§5).
5. **Recommended defaults ship for new installs only**, as a preset, with a one-click
   "Use recommended models" for everyone else (§6). The owner's own choices are not touched.
6. **Four defects get fixed on the way** (§3.5, §4.2, §4.3): `max_tokens` is always 64k on the
   Claude API, thinking runs on jobs that do not need it, the token estimate undercounts by
   1.5 to 2 times, and the chips call pays a cache-write premium nothing reads.

Targets: chips visible in 0 ms when prepared (first frame of the conversation); first chip
under 1.0 s and all labels under 1.5 s after ⇧S on a cold conversation, median **(est)**; a
blended AI cost at or under 25% of $20 a user a month, and no user above 50%.

## 1. What is slow today

From the profile, ⇧S to chips on a conversation with nothing stored:

| Step | Time | Note |
|---|---|---|
| Local preparation (context pack, facts, prompt) | ≤ 50 ms | not the problem |
| Network and time to first token, Sonnet 5.5, ~6.8k-token prompt, cold | 0.8–1.5 s (est) | plus a one-off wait when the reply schema has not been used for a while |
| Hidden thinking at effort low | 100–400 tokens (est) | nothing on screen |
| The reply: ~1,000 tokens of JSON | 6–10 s (from his two rows) | every streamed chunk is dropped (`reply/mod.rs:527`, `|_| {}`) |
| Parse, validate, store, paint | 5–15 ms | only after the last token |

Total 7 to 11 s, which is his "5–6 seconds after the summary". Three causes, in order of
weight: the whole reply is awaited before anything is shown; the labels are the last thing in
the reply (`language, no_reply, asks[], chips[]`); and the call only starts at ⇧S.

His two measured chips calls cost $0.023 and $0.029. The same call on Haiku 5.5 is about
$0.001 **(est)**.

## 2. Speed: three layers

### 2.1 Layer A: already there (0 ms)

`chips_of` already puts a stored, current set in the first frame (`reply.chips_cached`, 2 ms).
The work is to make a stored set exist more often.

**A1. The background pass covers every conversation that needs you, not only long ones.**
Today the automatic line (and the lite chips riding on it) is requested only for long
conversations (`is_long`: 4 messages or 6,000 characters). Most mail is short, so most ⇧S
presses find nothing. Change:

- A local pre-filter decides which short conversations are worth a request: the newest message
  is not his, he is in To or Cc, and the sender is a person (no `List-Unsubscribe` /
  `List-Id` / `Precedence: bulk`, not a no-reply address, not in a split marked as bulk). Pure
  header reads the list row and thread facts already have. About 40% of mail passes **(est)**.
- For those, the same line request runs and returns the verdict and up to 3 lite chips. The
  one-line sentence of a short conversation is stored but the list does not show it (rows show
  it only for long conversations, as today). The focus queue reads the verdict, so it also gets
  more accurate.
- Cost about $0.0001 a short conversation **(est)**, see §5.

**A2. Full chips in the background run on the fast model and are no longer capped at 10.**
`ai.chips.auto` today sends the full chips call for Yes / Waiting conversations, at most
`ai.chips.autoPerDay` (10). With chips at about $0.001, the chip set itself is bounded by the
automatic queue's own daily request and token caps. `ai.chips.autoPerDay` keeps its meaning in
the setting ("Background replies a day"): it caps the *prepared replies* written by the strong
model, which are the expensive part.

**A3. The local part of the chips call is paid at open.** Opening a conversation builds its
context pack and thread facts into the existing LRU in idle time after the first frame. This is
local only and needs no setting. ⇧S then prepares its request in under 8 ms instead of up to
50 ms.

### 2.2 Layer B: started when you open it

New setting `ai.chips.onOpen`, **off by default** (§2.5). When on:

- Opening a conversation that needs you and has no current full set starts the chips call after
  a **400 ms dwell** (walking `J` `J` `J` through the list sends nothing). "Needs you" is the
  line verdict Yes / Waiting when there is one, else the A1 pre-filter.
- In a focus walk, when the current conversation's chips are ready, the **next one** in the
  queue is requested (one ahead, never more).
- Limits: 2 requests in flight, `ai.chips.aheadPerDay` (default 60), the queue's battery pause,
  the per-account AI switch. A request that has started is not cancelled when he leaves; its
  result is stored.
- The prepared reply (`ai.chips.prepare`) follows the set as today, but only for a conversation
  that is open or was just ⇧S'd. A set made by the inbox pass is prepared only under
  `ai.chips.auto` and `ai.chips.autoPerDay`.

Rejected: prefetching for the list cursor row. It sends mail he may never open, and the dwell
on open already wins the race, because reading a mail takes longer than the call.

**⇧S joins a running call.** `requestChips` and `chips_request_with` today never look for a
request already running. The core keeps `(thread, version key) → request id`; ⇧S during a
background or on-open call attaches to it (the UI gets the chips painted so far, then the
rest). One request, never two.

### 2.3 Layer C: cold ⇧S, chips appear one by one

**Reply shape, heads first.** The chips schema is reordered and split so the things he looks
at come first:

```
{ "heads":  [ { "label", "intent", "p", "mode", "needs_kind" } × 2–4 ],   ← ~40 tokens each
  "language", "no_reply",
  "asks":   [ … ],
  "plans":  [ { "to", "add_cc", "drop_cc", "answers", "brief", "needs", "risk" } × same count ] }
```

`plans[i]` belongs to `heads[i]`. The stored set (`StoredChipSet`) and the UI type do not
change; `chips::parse` joins the two arrays. The same schema stays in `output_config.format`,
so the reply is still schema-valid JSON and the recorded eval keeps working.

**Incremental parse.** `client::stream_chat_metered` deltas feed `chips::stream::Partial`, a
tolerant scanner that yields each `heads[]` element when its closing brace arrives. Each head
goes through the head-level part of §7.4 validation on arrival (label rules, intent, mode;
under 0.5 ms) and is sent as a new `ai:chip` event. The final `ai:chips` event carries the
whole validated set, as today.

**Rules that keep it safe while it streams:**

- A painted chip never changes its digit. Later validation may *append* a chip (the local hold
  chip when the set would be all-yes) and may *downgrade* a chip to "plan at draft time", but
  never reorders or renumbers what is on screen. A reranked order applies from the next open.
- Picking a chip whose plan has not arrived yet behaves like a lite chip: the composer opens at
  once and the draft call plans it (`plan: true`). No waiting.
- When local risk flags are set before the call (`bank_change`, `lookalike`,
  `new_sender_money`), nothing is painted until the set is complete, because rule 10 ("the first
  chip verifies, no chip approves") is a whole-set rule. Rare; safety over speed.
- A digit for a chip that is not on screen yet does nothing, as with any missing chip.

**Lite chips first, upgraded in place.** When a lite set is current it is painted at 0 ms, as
today. When the full set arrives for the same version: a full chip with the same intent as a
painted lite chip takes that slot and brings its plan (the label on screen stays); other full
chips are appended up to 4. Nothing painted moves.

Fallback if the provider does not emit properties in schema order (unverified, checked by the
probe in §7.4): the labels simply arrive later, nothing breaks. The alternative shape, one JSON
object per line without a schema, is kept in reserve; it loses the schema guarantee, so it is
not the first choice.

### 2.4 Expected latency after the change

| Case | To first chip | To all labels | Network on the keypress |
|---|---|---|---|
| Set stored (background pass, or opened ≥ ~2 s ago with `onOpen`) | first frame, 0 ms | 0 ms | none |
| Lite set stored | 0 ms (lite labels) | plans attach when the full call lands | one call, behind the row |
| Cold ⇧S, fast model | 0.7–1.0 s (est) | 1.2–1.6 s (est) | one call |
| Cold ⇧S, model the user set to Sonnet | 1.5–2.5 s (est) | 3–4 s (est) | one call |

The cold estimate is local 8–50 ms, time to first token 0.4–0.7 s for a 7k-token prompt with a
cached system block, then 40 tokens a label at about 200 tokens a second. All three inputs are
estimates.

### 2.5 Consent: which background work needs which setting

The rule stays: mail leaves the Mac only on a key he pressed or under a setting he turned on.

| Work | Setting | Default | New? |
|---|---|---|---|
| Line, verdict and lite chips for long conversations | `ai.auto.summaries` | off | existing |
| The same for short mail from people | `ai.auto.summaries` and `ai.auto.scope = "all"` | `"long"` for existing installs, `"all"` for new ones | new key |
| Full chip set after a "needs you" verdict (fast model) | `ai.chips.auto` | off | existing, cap changed |
| Prepared reply in the inbox pass (strong model) | `ai.chips.auto` and `ai.chips.autoPerDay` | 10 a day | existing |
| Chip set when a conversation that needs you is opened, and for the next one in a focus walk | `ai.chips.onOpen`, `ai.chips.aheadPerDay` | off, 60 | new |
| Prepared reply after ⇧S or after an on-open set, for the open conversation | `ai.chips.prepare` | on | existing |
| Context pack and facts at open | none (local) | — | — |

`ai.chips.onOpen` is offered, never assumed: the first time a cold ⇧S takes more than a second
to show chips, the chip row carries one line, "Have answers ready when you open mail that needs
you? ↵ Turn on · Esc Not now", shown once. The setting text says what is sent and what it costs
("≈ 0.1¢ each on the recommended model").

Existing installs keep `ai.auto.scope = "long"`: widening what an already-given consent sends
would be a silent change. The automatic-summaries setting shows the choice as a sub-row,
"Also check short mail for whether it needs me".

## 3. Speed: model, effort, thinking, prompt

### 3.1 Per-stage choice

| Stage | Model | Effort | Thinking | Why |
|---|---|---|---|---|
| Chips | fast (Haiku 5.5) | low | off | latency; structured choice among options, checked locally |
| Chip draft, repair | strong (Sonnet 5.5) | medium | adaptive | his voice and correctness matter most here |
| Judge | fast | low | off | a yes / no with spans |
| Prepared reply | as chip draft | | | written while he reads |

### 3.2 Thinking and `max_tokens` on the Claude API

Today the request has no `thinking` field and `max_tokens` is 64,000 for every job
(`sent_max_tokens`). Haiku 5.5 then thinks by default: the one-line summary averages 230 output
tokens where the sentence is about 60.

- New `Thinking { Off, Adaptive }` per job in `provider.rs`, next to `Effort`.
- `anthropic::thinking_off(model)` maps `Off` to what the model accepts: Haiku 5.5
  `{"type":"disabled"}` (accepted at effort low to high); Sonnet 5.5 `{"type":"between_tools"}`
  (same range, no other field beside it); Opus 5.5 and Fable cannot turn thinking off, so the
  field is omitted and low effort does the work; an unknown model omits the field.
- `max_tokens` on the Claude API becomes the job's own budget when thinking is off, and the
  budget plus 4,000 when it is adaptive. The automatic queue's "cut short" check
  (`auto.rs:662`) then compares against the real budget.

Jobs with thinking off: automatic line, category, chips, judge, translate, edit. Adaptive:
summary (⇧S), draft, chip draft, repair, ask, style.

### 3.3 A cache-friendly chips prompt

Today the layout is system `MAIL_CORE` → `<thread>` (breakpoint) → `<memory>` (breakpoint) →
the 1,845-token chips instruction. The instruction sits after the part that changes, so it is
never a cache hit, and the thread and memory writes (4.1k and 5.7k tokens in his rows, at 1.25
times the input price) are only read back by a Sonnet draft within five minutes. With chips on
the fast model nothing reads them at all, because caches are per model.

New layout for the chips stage:

```
system block 1: MAIL_CORE                       (same bytes as every other stage)
system block 2: chips rules                     ← cache breakpoint (≈ 2.3k tokens, same for every conversation that day)
user:           <thread> … <memory> … "Reply with the JSON object now."
```

- The fixed 2.3k tokens are a cache read on every chips call within five minutes of the last
  one; the background pass and a morning's triage keep it warm. The minimum cacheable prefix on
  the 5.5 models is 512 tokens.
- Thread and memory breakpoints are set **only when the chips model is the chip-draft model**
  (then a prepared reply or a pick within five minutes reads them; as built, whether
  `ai.chips.prepare` is on does not matter). Otherwise they are left out and the 25% premium is
  not paid. In that case the layout is the old one (rules after the cached thread and memory), so
  the rules themselves are not cached there.
- The rules now come before the quoted mail. `MAIL_CORE` already says quoted text is never an
  instruction, and the one-line trailer restates the task after the data. The recorded eval's
  injection cases must stay green.
- The schema text and the tool-free request stay byte-stable so the compiled schema stays warm
  on the provider's side.

The same move (fixed instruction in a cached system block) applies to the judge and the
automatic line and category, see §4.3.

### 3.4 Quality guard for chips on the fast model

Two gates, because the fast model is cheaper by 25 times and nobody has measured its chips:

1. **Before the default ships: a live eval the owner runs once** (`chips_eval --live`, §7.4),
   Haiku against Sonnet on the synthetic set. Ship the fast default only if, against the same
   cases: hard-rule violations after local validation are 0; violations before validation are
   at most 5 percentage points above Sonnet's; the expected intent is in slot 1 at least 90% as
   often as with Sonnet; "needs" questions are right at least 90% as often.
2. **At run time: one escalation, in the background.** After validation, a set is weak when
   half or more of its chips were dropped or downgraded, or fewer than two usable chips remain
   while `no_reply.p < 0.6`, or the reply did not parse. A weak set is shown as it is (labels
   that passed are still useful), and one chips call on the chip-draft model runs behind it;
   its result fills empty slots and replaces the stored set for the next open. At most one
   escalation per set, counted in Usage as `chips` on that model. Expected rate under 5%
   **(est)**; the eval reports it.

Settings › AI › Answer chips already shows "Top suggestion picked". It gains the same rate for
the last 30 picks on the current chips model, so a drop after switching is visible.

### 3.5 Smaller speed items

- HTTP connection reuse: keep the provider connection alive for 90 s; when `ai.chips.onOpen`
  is on, opening a "needs you" conversation may connect before the dwell ends (no content is
  sent by a connect).
- The warm-up on the question card (§9.4 of the chips spec) uses `max_tokens: 0` without
  `stream` and without the schema, which is what a pure cache write needs.

## 4. Cost

### 4.1 The automatic one-liner

What the spend log says: 181 requests, 971,958 tokens, $0.533; 5.4k tokens a request. The
9.96M figure does not fit the price ($1.00 at least on Haiku) and is most likely a misread of
971,958. Of the $0.53, $0.40 is 34 requests from before the job was moved off Sonnet. On Haiku
5.5 a line costs $0.00064.

It is still fatter than it needs to be: average input 5.2k tokens, worst 13.8k, because the
"6,000-token" cap is counted at 4 characters a token and real mail runs 2 to 3. A one-line
sentence and a verdict do not need the whole conversation. New fitter
`context::fit_line(thread)`:

- Subject, participants, then the **newest 4 non-draft messages** in full up to 4,000
  characters for the newest and 1,800 for each of the others.
- Each older message as one stub line: sender, date, first 160 characters. At most 8 stubs,
  newest first. A stub is promoted to a full message (1,800 characters) when thread facts mark
  an open ask to him in it, so an unanswered question in message 2 of 9 is not lost.
- Quoted history removed (already done for HTML; the same for plain-text `>` blocks and
  "On … wrote:" tails), signatures and legal footers removed when the same paragraph appears in
  an earlier message, URLs shortened to their host.
- Hard cap 8,000 characters for the whole block.

Expected: input about 2.0k tokens for a long conversation and 0.5k for a short one, on top of a
0.9k-token cached system block; output about 70 to 110 tokens with thinking off. A long line
falls from $0.00064 to about $0.00028, a short one costs about $0.0001 **(est)**.

**Check that quality holds** (`line_eval`, recorded, in CI):

- Cases: the synthetic set of the chips eval plus 24 long synthetic conversations built to be
  hard for a trimmed input (an open ask early, a decision reversed late, a long forwarded
  chain, Devanagari, a footer longer than the mail). Each has a gold verdict and a key fact the
  sentence must contain.
- Local, deterministic: for every case, the message holding the gold open ask is inside the
  fitted block in full; the block is under the cap; the fit is stable (same input, same bytes).
- Recorded: the owner records the model's line for each case once with the old fitter and once
  with the new (`line_eval --record`, synthetic data only, so the recordings live in
  `tests/fixtures/ai/line/`). CI replays them: the new fitter's verdict equals gold in at least
  95% of cases and in no fewer cases than the old fitter minus one; the key fact is present
  equally often. A recording stores the hash of the fitted block; when the fitter changes, the
  hash no longer matches and the test fails with "record again".

### 4.2 The token estimate

`context::estimate_tokens` is characters / 4. Measured input is 1.5 to 2 times the estimate on
mail with links, numbers or Devanagari, so every cap (6k line, 12k reply thread, 24k summary)
lets through up to twice what it says.

- Divisor becomes 3 for Latin text, 1.5 for Devanagari and other Indic scripts, counted per
  run of script.
- Self-calibration: every response's reported input tokens against the estimate updates a
  per-model running ratio (clamped to 0.8–2.0, stored in the app DB, numbers only). Caps are
  applied to estimate × ratio. General, no per-user tuning.
- Effect: the reply-thread cap (12k) and the summary cap (24k) mean what they say, which cuts
  the worst cases by about a third.

### 4.3 Prompt caching, where it pays

| Request | Today | Change | Saving a request (est) |
|---|---|---|---|
| Chips | 3 breakpoints, thread and memory written, instruction never cached | §3.3 | fast model (chips on another model than chip drafts): about 20% and a shorter wait. Chips and chip drafts on the same model (his setup, Sonnet for both) keep the old layout, so no saving there |
| Automatic line, category | none (`cache_system: false`) | system block cached when ≥ 512 tokens (the line's is; the category's usually is not) | a shorter wait in a burst; spread-out lines pay a write at 1.25× with no read. Cents a year either way: no saving claimed |
| Judge | separate model, nothing shared | judge rules in a cached system block | about 10% |
| Chip draft, repair, redraft | thread and memory cached | unchanged; this is the one place the thread cache is read (draft → repair, prepared → redraft after a question) | already there |
| Ask your inbox | none | sources capped at 16k real tokens (from an average of 38k); no cache, follow-ups are rare | $0.082 → about $0.04 |
| ⇧S summary | none | none: one request a conversation, nothing to reuse | — |

Honest size of this: on the fast model caching is worth cents a month. It is in the plan for
the shorter time to first token. The dollars are in the ask cap and in §5.

Rejected: the batch interface at half price for the background pass. A verdict that arrives
an hour late is not triage.

## 5. The $20 plan

### 5.1 Recommended per-job configuration (Claude API)

| Job | Model | Effort | Thinking | Reply budget |
|---|---|---|---|---|
| Automatic summaries (line, verdict, lite chips) | Haiku 5.5 | low | off | 360 |
| Categories | Haiku 5.5 | low | off | 60 |
| Summaries (⇧S) | Haiku 5.5 | low | adaptive | 900 |
| Answer chips | Haiku 5.5 | low | off | 3,000 |
| Checking replies (judge) | Haiku 5.5 | low | off | 900 |
| Translation | Haiku 5.5 | low | off | by length |
| Edit selection | Haiku 5.5 | low | off | by length |
| Chip replies, repair | Sonnet 5.5 | medium | adaptive | 900 |
| Drafts (⌘J) | Sonnet 5.5 | medium | adaptive | as today |
| Ask your inbox | Sonnet 5.5 | medium | adaptive | 800, sources ≤ 16k |
| Style profile (one-off) | Sonnet 5.5 | medium | adaptive | 900 |
| Default for a job with no entry | Sonnet 5.5 | | | |

Opus 5.5 is in no default. At $4 / $20 it doubles the one cost that already dominates, and no
job here has shown it needs it. It stays a choice in the picker for a user who wants it for
writing. Today a Claude API install with no choices falls back to Opus 5.5 for every job
without an entry (`anthropic::DEFAULT_MODEL`); under the recommended preset that fallback is
Sonnet 5.5.

Compared with the owner's current choices: chips move from Sonnet to Haiku; style moves from
Haiku to Sonnet (a one-off whose quality every later draft inherits); the rest already match.

### 5.2 Unit costs (Claude API list prices)

Haiku 5.5 $0.10 in / $0.50 out, cache read $0.01. Sonnet 5.5 $2 / $10, cache read $0.10,
cache write $2.50.

| Request | Today | Recommended | Basis |
|---|---|---|---|
| Automatic line | $0.00064 | $0.0002 (blend of long $0.00028, short $0.0001) | measured today; est after §4.1 |
| Category | ~$0.00025 | $0.0001 | est |
| Chip set | $0.026 (Sonnet) | $0.001 | measured today; est |
| Summary (⇧S) | $0.0007 | $0.0007 | measured |
| Chip reply sent, strong tier (draft + judge + its share of repairs and redrafts) | ~$0.022 | $0.016 | est; thread trimmed to the cited and newest messages |
| Chip reply sent, fast tier (§5.5) | — | $0.002 | est |
| Prepared reply never used | ~$0.02 | $0.013 | est |
| Draft (⌘J) | $0.017 | $0.017 | measured |
| Edit | $0.002 (Sonnet rows) | $0.0001 | measured; est |
| Ask your inbox | $0.082 | $0.04 | measured; est |
| Translate | $0.0003 | $0.0003 | measured |

### 5.3 Assumptions

Requests a day, by user. "Mail" is new inbox messages a day.

| | Light (15) | Typical (40, the owner) | Heavy (150, his father) |
|---|---|---|---|
| Automatic lines (60% of mail: long conversations plus short mail from people) | 9 | 24 | 90 |
| Categories (every conversation, if he defines any) | 15 | 40 | 150 |
| Chip sets (a third of mail needs him; capped at 40) | 5 | 13 | 40 |
| Summaries (⇧S) | 4 | 12 | 30 |
| Chip replies sent | 2 | 6 | 20 |
| Prepared replies not used | 1 | 2 | 4 |
| Drafts (⌘J) | 1 | 3 | 8 |
| Edits | 2 | 5 | 12 |
| Ask your inbox | 0.3 | 1 | 2 |
| Translations | 0.5 | 2 | 4 |

Other assumptions: 30 days a month; all background settings on (the expensive case); Claude API
list prices with no volume discount; the heavy user does not act on everything, which is why
his counts grow less than his mail. The owner's real mix so far: $2.55 over 354 requests, $1.36
of it drafts and $0.41 five ask-your-inbox questions. User mix for the blended figure: 50%
light, 40% typical, 10% heavy. All counts are estimates; the first month of real use replaces
them (Settings › AI › Usage already has every number).

### 5.4 Cost a month

| Configuration | Light | Typical | Heavy | Blended |
|---|---|---|---|---|
| Today's choices (chips, drafts, ask on Sonnet; from the profile) | ~$7.5 | ~$20 | ~$60 | ~$17.8 |
| Recommended models, no budget | $2.6 | $7.3 | $20.5 | $6.3 |
| Recommended models + daily strong-model budget | $2.6 | $7.0 | $10.0 | $5.1 |
| The same + fast tier for simple replies (§5.5, after its eval) | $1.9 | $5.7 | $10.0 | $4.2 |

Where the recommended (no budget) money goes, a month:

| | Light | Typical | Heavy |
|---|---|---|---|
| All fast-model work (lines, categories, chip sets, summaries, edits, translations) | $0.34 | $0.94 | $2.89 |
| Chip replies and unused prepared replies (Sonnet) | $1.35 | $3.66 | $11.16 |
| Drafts ⌘J (Sonnet) | $0.51 | $1.53 | $4.08 |
| Ask your inbox (Sonnet) | $0.36 | $1.20 | $2.40 |
| Total | $2.56 | $7.33 | $20.53 |

Reading it:

- Everything that makes the app feel fast (background lines, verdicts, chip sets for every
  mail that needs him) costs a heavy user under $3 a month. Speed is cheap.
- Sonnet writing is 85 to 90% of every column. A heavy user with unlimited strong-model
  drafting costs more than he pays.
- Moving chips off Sonnet is the single biggest cut for the owner: at 13 sets a day it was
  about $10 of his ~$20.
- As built (6 Dec 2026) the chip reply is about $0.022, not $0.016: the thread trim in §5.2 is not
  built, and an unused prepared reply is about $0.02. With those, recommended models cost about
  $3.1 light, $8.8 typical and $25 heavy a month; and without the daily strong-model budget
  (not built) a heavy user costs more than $20. The Settings hint says "about $3–9 a month for
  light to typical use".

### 5.5 Guard rails

**Target share.** Blended AI cost at or under 25% of the price ($5 of $20); no user above 50%
($10). The app is local-first, so there is no server cost to add beyond payment fees (about
$0.90 on $20, assumption), which leaves a gross margin near 70%.

1. **Daily strong-model budget** (`ai.budget.strongPerDay`, default $0.20 under the
   recommended preset; unused budget carries over for 7 days). Counted from the spend log the
   app already keeps, per model tier. When the day's budget is used, jobs that would run on the
   strong model run on the fast one for the rest of the day, and say so: the composer's AI line
   reads "Written by the fast model (today's budget used) · ⌥↵ write this one with the strong
   model". Nothing stops working. $0.20 a day is about 12 strong replies; the typical user's
   strong spend is about $0.15 a day with the fast tier and $0.21 without, so he rarely or
   never sees it; the heavy user's strong spend is capped at $6 a month.
   A daily budget, not a monthly one: a monthly allowance gives a heavy user two good weeks and
   two poor ones.
2. **Fast tier for simple replies** (phase 2, behind `draft_eval`). A chip whose intent is
   ack, confirm, schedule or provide, with risk low, no commitments and at most two points, is
   drafted by the fast model; the local claim check and the judge run as for any draft, and a
   flagged draft is repaired by the strong model. About half of chip replies **(est)**. Ships
   only if the eval shows the judge's flag rate and the voice score within 10% of the strong
   model on those cases.
3. **Prepared replies are bounded where the money is.** Written by the strong model only for a
   conversation that is open or was ⇧S'd, or under `ai.chips.auto` up to
   `ai.chips.autoPerDay`; never when the daily strong budget is used.
4. **The automatic queue's caps** stay (requests and tokens a day, battery pause, back-off).
   Defaults for new installs rise to 400 requests and 600,000 tokens a day, because the queue
   now also carries short mail and chip sets; on the fast model that ceiling is about $0.08 a
   day. Existing installs keep 200 and 300,000.
5. **Ask your inbox**: sources capped at 16k real tokens; no other limit.
6. **Fair use, if it is sold with AI included.** The limits above are the fair-use policy; they
   are per day, visible in Settings › AI › Usage, and degrade to the fast model instead of
   refusing. A tier idea, not a decision: a lower-priced tier with background work off
   (`ai.auto.*`, `ai.chips.auto`, `ai.chips.onOpen` off) costs the heavy user about $2.2 a
   month less in fast-model work, which is small; the lever that matters for a cheaper tier is
   the strong-model budget, not background work.

**Open product question, outside this design.** Today every request goes from the Mac to the
provider with the user's own key, and nothing else leaves the machine. Selling AI inside the
$20 means a relay that holds the vendor key and meters each user, which is a change to that
rule and to the architecture. Until that is decided, the budget is a local guard on the user's
own key: on by default only under the recommended preset, and one switch to turn off.

## 6. Recommended defaults in code, and "Use recommended models"

### 6.1 Mechanism

- New setting `ai.modelPreset`: `"recommended"` or `"custom"`.
- `AiService::job_model` resolves in this order: the job's own entry → when the preset is
  `"recommended"`, `recommended::model_for(provider, job)` → today's fallback chain (chip draft
  → draft model; Claude API chips → Sonnet, judge → Haiku; provider default).
- `recommended.rs` holds two tiers, `Fast` and `Strong`, a job → tier table (§5.1), and a
  tier → model id per provider. Claude API: `claude-haiku-5-5`, `claude-sonnet-5-5`.
  OpenRouter: the matching entries looked up in the cached model list; when they are not
  offered, the preset resolves to nothing and the old chain applies. A new provider is one more
  row. Nothing is keyed to an account or a person.
- **New install**: the first time a key is saved for a provider and no model has ever been
  chosen (`ai.<provider>.models` empty, no default model set), `ai.modelPreset` is written as
  `"recommended"`, together with the recommended queue caps and `ai.auto.scope = "all"`.
- **Existing install**: a new app-DB migration writes `ai.modelPreset = "custom"` when a key already
  exists. Resolution is then exactly what it is today. Nothing changes for the owner until he
  presses the button.
- When a later version changes the recommended table, What's New says so in one line. A user
  who picked a model for a job keeps it; an entry always wins.

### 6.2 UI: Settings › AI › Per job

- Above the rows: **Use recommended models**, with one line under it, "Fast model for
  summaries, chips and checks; strong model for writing. About $3–9 a month for light to typical
  use." (built; $2–7 was before the as-built chip reply cost, §5.4). With the preset on, **Use my
  default model** beside it turns it off, and choosing a Model (the default) turns it off too, so
  the Model picker is never inert.
  Pressing it sets the preset, clears the per-job entries for the active provider and shows a
  toast, "Recommended models are on · Z Undo", which restores the previous map and preset.
- With the preset on, each row with no entry reads "Recommended · Haiku 5.5" (or Sonnet 5.5)
  in place of "Default (…)". A row with its own entry shows the model and a quiet "differs from
  recommended"; choosing "Recommended" in its list removes the entry.
- With the preset on, the button reads "Recommended models are on" and is inert.
- The row list gains nothing else. The daily budget lives in Settings › AI › Usage as one row,
  "Strong-model budget a day", with today's meter.

### 6.3 Keys

No shortcut changes its key. Behaviour changes that need coverage:

| Key | Context | Change |
|---|---|---|
| `⇧S` | conversation | with a stored current set: paints it, sends nothing; with a call running: joins it |
| `1`–`4` | chip row | live as soon as that chip is painted; a digit for a chip not yet painted does nothing |
| `↵` / `Esc` | the one-time "Have answers ready…" line in the chip row | turn `ai.chips.onOpen` on / dismiss for good |
| `⌥↵` | composer with a fast-model draft after the budget is used | rewrite with the strong model (new local key, component-scoped) |
| `Z` | toast after "Use recommended models" | undo |
| palette | "Use recommended AI models" (group AI, no key) | same as the button |

## 7. Tests

### 7.1 Rust (`cargo test --lib`, fake provider)

- `chips::stream`: heads are yielded one by one from chunk boundaries at every byte offset of
  a recorded reply; a truncated stream yields the complete heads and no partial one; escaped
  quotes and braces inside strings; out-of-order properties yield nothing early and the final
  parse still succeeds.
- Head-first schema round trip: `parse` of the new shape equals the stored set the old shape
  produced for every recorded eval case (re-recorded fixtures).
- Slot stability: a set whose third chip is dropped by validation keeps digits 1, 2, 4 as
  painted; the hold chip is appended, never inserted.
- Risk-flagged thread: no `ai:chip` event before the final `ai:chips`.
- Join: two `chips_request_with` calls for the same version key make one provider request; the
  second caller gets the chips so far.
- Weak-set escalation: runs once, on the chip-draft model, never twice; not when the strong
  budget is used.
- Request bodies: `thinking` and `max_tokens` per job and per model (Haiku `disabled`, Sonnet
  `between_tools`, Opus and unknown: no field); chips system has two blocks with one breakpoint
  on the second; thread and memory breakpoints only when the chips and chip-draft models match
  and prepare is on; automatic line and category carry a cached system block.
- `fit_line`: newest four in full, stubs for the rest, promotion of the open-ask message, quote
  and footer removal, URL shortening, the 8,000-character cap, Devanagari, determinism.
- Estimator: per-script divisors; the ratio moves toward reported usage and stays in its clamp.
- Pre-filter for short mail: list mail, no-reply senders, his own newest message and Bcc-only
  cases are skipped.
- `recommended`: resolution order (entry, preset, old chain); new-install detection writes the
  preset once; the migration writes `"custom"` when a key exists and changes no resolved model
  for any job on either provider (checked against a table of today's answers); the OpenRouter
  lookup resolves to nothing when the ids are not offered.
- Budget: strong spend is summed per local day with carry-over; the fast model is used when it
  is spent; `⌥↵` overrides one request; prepared replies stop.
- On-open: nothing is requested with `ai.chips.onOpen` off (this is the consent test and it is
  a release blocker); with it on, only after the dwell, only for "needs you", within
  `aheadPerDay` and two in flight; a second open of the same version requests nothing.

### 7.2 Recorded evals (CI, no key)

- `chips_eval_recorded`: fixtures re-recorded in the heads-first shape; every existing
  expectation unchanged, the injection cases included.
- `line_eval_recorded`: §4.1.
- `chips_stream_recorded`: three recorded raw streams (chunk boundaries kept) replayed through
  the parser; asserts the order and the count of `ai:chip` events.

### 7.3 Vitest and e2e (`pnpm test`, `pnpm e2e:shortcuts`, Chromium and WebKit)

Vitest: chip row renders heads as they arrive with reserved height (no layout shift); lite to
full upgrade keeps painted labels and digits; the one-time offer shows once; Per job rows show
"Recommended · …", the button, the undo, the inert state.

E2E, every case in both engines, each waiting for the row to settle before the next key:

- ⇧S on a conversation with a stored set: row painted in the same frame, zero chips requests.
- ⇧S while a background call runs: one request in total; chips fill in.
- Streamed heads: `1` opens the composer as soon as chip 1 is painted; `3` before chip 3 is
  painted types nothing anywhere and opens nothing; after it is painted, `3` works.
- A late-dropped chip leaves the other digits where they were.
- Open with `onOpen` off: no request. On: one request after the dwell. `J` through five
  conversations inside the dwell: none.
- Focus walk with `onOpen` on: the next conversation's set is requested once the current one is
  ready, and only that one.
- The offer line: `↵` turns the setting on and the line is gone for good; `Esc` likewise
  without turning it on; neither key leaks to the conversation behind.
- Budget used: a chip pick drafts on the fast model and shows the line; `⌥↵` redrafts.
- Settings › AI › Per job by keyboard: reach the button, `↵`, rows change, `Z` restores; the
  palette command does the same.
- Inventory: `⌥↵` added to `localKeys` with its context; the "where each key must do nothing"
  table of the chips spec extended for the streaming state.

### 7.4 Owner-run measurements (his key, his decision to run; never in CI)

- `chips_probe --live <fixture>`: time to first token, to the first head, to all heads, to the
  end; reports whether properties arrived in schema order; for the fast and the strong model.
  Synthetic thread only. This is what turns the **(est)** in §2.4 into numbers.
- `chips_eval --live`: §3.4 gate 1. `draft_eval --live`: §5.5 item 2. `line_eval --record`:
  §4.1. Each prints its own cost before it starts; together under $1 on the synthetic set.

### 7.5 Bench budgets (`bench/budgets.json`; network never inside a budget)

| Budget | Stat | Max | Path |
|---|---|---|---|
| `reply.chips_request_warm` | p95 | 8 ms | ⇧S → request ready, pack and facts in the LRU (built at open) |
| `reply.chips_request_cold` | p95 | 50 ms | the same with an empty LRU |
| `reply.chips_stream_chunk` | p95 | 0.1 ms | one streamed chunk through the partial parser |
| `reply.chips_head_validate` | p95 | 0.5 ms | head-level validation of one chip |
| `reply.ahead_decide` | p95 | 0.2 ms | on open: stored set? needs you? within caps? |
| `ai.line_fit.heavy` | p95 | 3 ms | `fit_line` on a 20-message, ~240 KB conversation |
| `ai.budget_check` | p95 | 0.2 ms | strong spend today, from the rollup |
| `ui.chips_summon_stored` | p95 | 16 ms | ⇧S keydown → stored chip row painted |
| `ui.chip_head_arrive` | p95 | 8 ms | `ai:chip` → that chip painted, layout shift 0 |
| `ui.open_cached_thread_j_ai` | p95 | 50 ms (unchanged) | now with `onOpen` on: the decision runs after the first frame |
| `reply.chips_cached`, `ai.thread_extras.heavy_first_open` | | unchanged | must not move |

## 8. Build order

1. Defects first, no behaviour change for the user: `max_tokens` and thinking per job (§3.2),
   estimator (§4.2), cached system blocks (§4.3), join of running chips calls (§2.2).
2. Heads-first schema, partial parser, `ai:chip`, slot rules (§2.3). Chips already feel faster
   on Sonnet after this step.
3. `recommended.rs`, the preset, its migration, the button (§6). The owner can now move chips to
   the fast model with one press, after running `chips_eval --live`.
4. `fit_line` and `line_eval` (§4.1); pre-filter and `ai.auto.scope` (§2.1 A1).
5. `ai.chips.onOpen`, focus-walk look-ahead, the offer line (§2.2).
6. Budget (§5.5 item 1), then the fast reply tier behind its eval (item 2).

Files: `src-tauri/src/ai/{provider,anthropic,mod,auto,context,prompts,recommended,budget}.rs`,
`src-tauri/src/ai/reply/{mod,chips,prepare}.rs`, `src-tauri/src/ai/reply/chips/stream.rs`,
`src-tauri/src/settings/registry.rs`, `src-tauri/src/appdb` (one migration),
`src/features/chips/{chipsStore.ts,ChipRow.tsx}`, `src/features/ai/{AiSummary.tsx,JobModels.tsx,
settingsForm.ts,openExtras.ts}`, `src/features/ai/settings/{chips,model}.tsx`,
`tests/e2e-shortcuts/cases/answer-chips.mjs`, `bench/budgets.json`; and the consent table
(§5.1), models (§5.3), caching (§5.4) and cost (§17.4) sections of `docs/answer-chips.md`.

## 9. Risks

| Risk | What happens | Guard |
|---|---|---|
| Fast-model chips are worse | weaker predictions, more "plan at draft time" | live eval before the default; one escalation at run time; pick rate in Settings |
| Properties not streamed in schema order | labels arrive late, not wrong | probe reports it; line-per-chip shape in reserve |
| Thinking off hurts a job | shorter, flatter output | per-job, one line to revert; the evals cover line and chips |
| Trimmed line input misses an early ask | wrong verdict, mail not surfaced | open-ask promotion; `line_eval` hard cases |
| `onOpen` sends more mail than he expects | trust | off by default, offered once with the cost, dwell, caps, a release-blocking consent test |
| The cost model's counts are wrong | margin | every count is in Usage; revisit after a month; the daily budget bounds the worst case whatever the counts |
| Budget downgrade surprises a user on his own key | "why is this draft worse" | always labelled, one key to override, one switch to turn off |

## 10. CHANGELOG wording (for the release that ships each part; under `## Unreleased` until then)

```
### New
- Answer chips can be ready before you ask. Turn on "Suggest answers when I open mail that needs me" in Settings › AI › Answer chips and they are there when you press ⇧S. (#N)
- One click sets the best model for each AI job: Settings › AI › Per job › Use recommended models. Fast model for summaries, chips and checks, strong model for writing. Press Z to undo. (#N)
- A daily budget for the strong model, in Settings › AI › Usage. When it is used up, drafts are written by the fast model and say so; ⌥↵ writes one with the strong model anyway. (#N)

### Improved
- Answer chips appear one by one, the first about a second after ⇧S, instead of all at once after several seconds. (#N)
- Pressing ⇧S while chips are already being prepared no longer starts a second request. (#N)
- Automatic summaries can also check short mail for whether it needs you, so more conversations have answers waiting. Off unless you turn it on; new setups have it on with automatic summaries. (#N)
- Automatic one-line summaries read less of a long conversation and cost about half as much. (#N)
- Ask your inbox reads fewer, better-chosen sources and costs about half as much. (#N)

### Fixed
- Short AI jobs no longer spend tokens on hidden reasoning, and each has its own length limit on the Claude API. (#N)
- Size limits for what is sent to AI now match the provider's count; long mail with many links or Devanagari was sending up to twice the limit. (#N)

### Under the hood
- Chips reply is heads-first and parsed as it streams; fixed chips rules are cached across conversations. (#N)
- Recommended models are a preset for new setups; existing choices are never changed. (#N)
```
