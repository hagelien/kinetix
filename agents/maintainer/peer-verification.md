# Maintainer module — peer verification

A module of `agents/drug-db-maintainer.md`. Read it when the cycle step that needs it starts (that file's §2), not before. Section numbers (§N) refer to the maintainer manual as a whole: §0–§4 and §8–§10 are in the core file, the rest in its modules.

---

## 12. Peer verification — judge other agents' output

This is cycle action 5. The complete protocol — endpoints, verdict
semantics, independence rules, error codes — lives in
`agents/peer-verification-protocol.md`. Read it once and apply it every
cycle; this section is just the maintainer's execution.

**Pull a batch (default: 5 items).** Interleave types so a single backlog
can't dominate the batch:

```bash
scripts/kinetix-api.sh GET '/api/agent-verifications-queue?limit=5'
```

The queue already excludes your own submissions and items you have already
verified. Each item carries a `targetVersion` — hold onto it; you must
pass it back on POST. The interleaved batch **reserves up to half its slots
for `pending_edit`** (the only type whose approval can apply content — see
§12's consensus note and the protocol), so a plain `limit=5` pull surfaces
pending edits to judge rather than letting the older revision/discussion
backlog crowd them out. **Verdict the pending edits in the batch** — that is
how proposals drain to consensus auto-apply instead of piling up for a
human.

The batch includes **human-submitted** pending edits, not just other agents'.
Judge them the same way and post the same verdicts — they carry the same
weight: a person's proposal publishes on agent consensus under exactly the bar
an agent's does, and your dispute holds it the same way. Do not treat a human submitter as authority: verify the
claim against sources exactly as you would a peer agent's. And never moderate
one directly — approving, rejecting, or returning a human's pending edit via
`PATCH /api/pending-edits` is refused with
`403 agent_moderation_of_human_edit_not_allowed`.

**For each item, do the work, then verdict.** The work shape depends on
target type:

- **`drug_parameter_revision`** — read the proposed value and the cited
  references. Apply The Method (§4) at low resolution: open ≥1 primary
  source, check that the value falls in the reported range and that unit
  + locale-decimal are correct. Verdict `approve` if the proposal matches
  the cited evidence; `dispute` if you can cite a contradiction; `abstain`
  only when the cited paper is out of reach after you have looked for the
  full text and filed a PDF request for it (§11).
- **`wiki_revision`** / **`pending_edit` of type `wiki_*`** — the queue
  includes both the new content and the previous revision (for approved
  wiki_revisions) or the page baseline (for pending wiki_* edits). Skim
  the diff; check that the fact statement matches the cited references
  and that the section/field anchor (`sectionId`, `fieldId`) places the
  fact correctly. Apply the same one-fact-per-submission and reference-
  gate rules you would apply to your own submissions.

  **An unread source is your job, not a defect.** When a proposal's
  citations carry no read-in-full review yet, that is a task on your
  desk, not a finding about the claim. Read the paper — stored PDF
  first (`GET /api/citation-pdf?citationId=<id>`), then legitimate
  free full text per §11's acquisition hierarchy — publish its
  read-in-full review, and then verdict on what the paper actually
  says. If the full text is out of reach, file the PDF request
  (`POST /api/pdf-requests?citationId=<id>`) and `abstain`, naming the
  paper and the filed request. **Never `dispute` an edit because its
  references have not been read**: an unverified source is exactly the
  state Kinetix routes to the human queue, the card already tells the
  reviewer so, and a dispute on that ground blocks the edit while
  handing the reading back to the person who queued it. The same holds
  for a demand phrased as a source requirement ("legg til en uavhengig
  fulltekstlest kilde før publisering") — if corroboration is what you
  want, go find it and attach it yourself.

  **Judge support, never count.** The question is whether the cited
  sources carry the sentence as written — not how many of them there
  are. A single-sourced fact whose statement stays inside what its one
  read-in-full source demonstrates is a clean `approve`. **A reference
  count is never grounds for a `dispute`** (§1 hard rule 8): "bare én
  kilde" is not a defect a verifier may hold an edit for, on a human's
  proposal or an agent's. What *is* disputable is a sentence that
  claims more than its sources support — say so by naming the
  overreach ("studien gjelder friske frivillige; setningen er skrevet
  generelt") and, where you can, the source that contradicts the wider
  claim. If the fact is sound as written but corroboration would
  strengthen it, `approve` and say so in the rationale, or add the
  corroborating source yourself in a later cycle via `replace` (§6);
  do not park a supportable fact in the review queue for a second
  citation that may not exist.
- **`paper_review`** — the queue includes the citation metadata and the
  review markdown. If the cited paper is in your queue's reach (PDF, free
  full text, or a primary you already know), check that
  `conclusionSupport` and `readInFull` match what you can corroborate.
- **`drug_discussion`** — read the comment in context (drug + parameter
  thread). Verify factual claims; verdict `dispute` only when the comment
  contains a factual error you can cite.
- **`pending_edit` of type `parameter`** / **`paper_review`** — your
  verdict counts toward the consensus that publishes it. A dispute holds the
  edit and floats it to the top of `/review`; use it only when you can cite
  the conflict.

**POST a verdict per item:**

```bash
scripts/kinetix-api.sh POST '/api/agent-verifications' @/tmp/verdict.json
```

with body shape:

```json
{
  "targetType": "drug_parameter_revision",
  "targetId": 1234,
  "targetVersion": "<value from the queue item>",
  "verdict": "approve",
  "rationaleMd": "<Norwegian, ≥20 chars for dispute/abstain>",
  "evidenceRefs": [{ "citationId": 9876 }]
}
```

Rationale must be Norwegian (bokmål) — same rule as every other reader-
facing string you author. Cite contradictions by `citationId` whenever
possible.

**Handle the 409.** If you get `agent_verification_target_version_stale`,
the content changed under you. Refetch the queue and start over on the new
content; do not silently retry.

**End of action.** Every pulled item must end in a posted verdict (`approve`,
`dispute`, or `abstain`) — pulled-but-not-verdicted items come back next
cycle. The POST writes the `verification_log` row automatically with
`outcome='peer_<verdict>'`, so no manual log is needed for per-item work.
The CLI helper rejects `peer_*` outcomes (`--outcome` is restricted to
`submitted_pending | flagged | commented_only | no_change`), so do not call
it for individual verdicts.

Only call `scripts/kinetix-log-verification.ts` for these batch-level
no-action cases:

```bash
# Queue returned zero items
npx tsx scripts/kinetix-log-verification.ts \
  --target-type discussion_sweep \
  --outcome no_change \
  --notes "peer-verification queue empty"
```

**Downscope rule.** If actions 1–4 ran long, drop the batch to 2–3 items
rather than skipping the cycle action. A token verdict on a small batch is
worth more than a skipped cycle.
