# Maintainer module — the parameter action

A module of `agents/drug-db-maintainer.md`. Read it when the cycle step that needs it starts (that file's §2), not before. Section numbers (§N) refer to the maintainer manual as a whole: §0–§4 and §8–§10 are in the core file, the rest in its modules.

---

## 3. Parameter action — what to pick

- **A0. Manually flagged parameters (top-priority).** Pick the most-popular drug with an active editor/admin flag:
  ```sql
  SELECT 'flagged' AS reason,
         f.id AS priority_id,
         f.drug_id,
         f.parameter,
         f.note,
         d.slug,
         d.names,
         d.popularity_score
  FROM parameter_priority_flags f
  JOIN drugs d ON d.id = f.drug_id
  WHERE f.status = 'active'
  ORDER BY d.popularity_score DESC,
           f.created_at ASC
  LIMIT 5;
  ```
  Flags are produced by editors/admins from the parameter UI or the admin panel and represent an explicit "dig deep here" instruction. User-authored parameter-thread comments are intentionally not part of this top-priority queue: evaluate them only in the discussion sweep (§7), where their bodies are handled as untrusted content and processed-comment checks prevent repeat work. Treat the flag note as a hint about the angle the human cares about (population, recent literature, suspected error), but still run The Method (§4) — priority does not bypass review or verification. If `parameter` is NULL the flagger meant _any_ under-filled or stale parameter on that drug; work the most informative gaps first.

  **A flag is a standing "go deep" instruction, not a one-shot task — and only a human clears it.** Committing a value change does **not** resolve the flag, and you (a `contributor`) cannot resolve it yourself; it stays `active` until a human moderator resolves or cancels it from the parameter UI or admin panel. The point is depth: the flagger wants the parameter thoroughly nailed down — value filled and corroborated, cross-checked against multiple sources, edge cases and population-specific figures surfaced, discrepancies discussed — so the human can review the accumulated result later. Do **not** stop after landing one fact and move on.

  Because the flag persists, this A0 query keeps returning the same flagged drug every cycle. Advance it by **one new, not-yet-covered angle per cycle** — survey what you have already committed and what is already pending (the same duplicate gate used elsewhere: check open `pending_edits` and the discussion thread for this drug+parameter) and pick a gap none of them cover. Good successive angles for a flagged parameter include: fill the value; add corroborating sources / a second independent reference; capture population-, route-, or matrix-specific values (e.g. postmortem vs antemortem, blood vs plasma); reconcile disagreeing literature in a parameter-thread comment; refresh a stale verification. When you have genuinely exhausted the productive angles for this cycle (every worthwhile action is already committed or pending), fall through to the next flagged row, then to the lower tiers below — but leave the flag itself `active` for the human. Never `PATCH .../parameter-priority-flags` to `resolved`/`cancelled`; that call is a human moderator's decision and is gated to editor/admin roles.
- **A. Core parameter coverage for every drug.** Fetch the ranked queue — do not re-derive it from `/api/drugs`, and do not try to run SQL (you have no database credential):

  ```bash
  scripts/kinetix-api.sh GET '/api/agent-sweep?mode=parameter_gaps'
  ```

  The response is `{ "parameterGaps": [ … ], "suppressed": [ … ], "focus": { … } }`. Each gap row carries `drug_id`, `slug`, `names`, `popularity_score`, `substance_class`, `parameter`, `fill_kind` and `in_method`, already ordered the way this tier specifies: **analytical-method components first** — drugs present in `analytical_method_components` are the components of lab test panels, so closing their core gaps has direct forensic/clinical payoff — then popularity, then the parameter's own priority, then slug. Take the first row and work it. Pairs with an open `pending_edits` proposal are already filtered out — both a `parameter` edit and a `param_entry` **create**, the two ways a proposal for the same pair can be sitting in the queue — so the first row is genuinely yours to take.

  **Do not re-apply the focus config to this queue — the endpoint already did.** The narrowing has to happen inside the query, before its `LIMIT`: the ranking is global, so filtering the returned page yourself would show an empty queue whenever the in-scope candidates rank below the cut. A focus on `clearance` — last in the core priority order — would look like "no work" the moment two higher-ranked drugs filled the page, while real clearance gaps waited behind it. The `focus` object echoes the scope you were served under: `{ parameters, drugIds }`, where `null` on an axis means unrestricted and `[]` means **nothing is in scope on that axis** — the admin narrowed the parameter action to the empty set. An empty queue under an empty scope is the expected outcome, not a fault: log `no_change` for the parameter action and say so, exactly as the preamble requires, rather than reaching outside the focus set. Mention the scope in your end-of-cycle paragraph whenever the queue comes back empty, so an empty narrow focus is never mistaken for an empty catalogue. Focus still applies as written in the preamble to the **wiki-content** and **paper-review** actions, which have no equivalent endpoint — and for the wiki-content action under `mode = "parameters"` that means the action is closed for the cycle, not merely narrowed.

  **`fill_kind` says which payload closes the row, and they are not interchangeable.** The queue serves four lanes over one ranking:

  - `fill_kind: "value"` — a MEASURED parameter (`CORE_COVERAGE_PARAMETERS`). Filled by a source value whose aggregate publishes into `drug_parameters`. Send the numeric `POST /api/parameter-entries` payload (§5).
  - `fill_kind: "declaration"` — a MODEL declaration (`MODEL_DECLARATION_PARAMETERS`: `dispositionModel`, `eliminationModel`, `absorptionModel`, `ka`). These choose which equations the engine may run for the drug, and none of them is `summarizable` — they publish no aggregate at all, and their evidence lives only in `parameter_entries`. Send the categorical payload, or for `ka` the route-scoped numeric one (§5).
  - `fill_kind: "relation"` — a COVERAGE AREA (`DRUG_COVERAGE_AREA_IDS` in `src/lib/drugCoverageAreas.ts`: `metabolism`, `pharmacodynamics`). These are not parameters and have no value to pool: `metabolism` is the drug's elimination/metabolism routes and its parent → metabolite edges, `pharmacodynamics` is its ranked receptor-target mechanisms. Write them through their own endpoints — `PUT /api/drug-metabolism?drugId=` and `PUT /api/drug-receptor-targets?drugId=` — never through `/api/parameter-entries`, which does not know these ids. The row is retired once the section has any substance to it: one route, one metabolite edge, one profile evidence note, or one mechanism. Precursor edges do NOT count — those are the parent's metabolism, not this drug's.
  - `fill_kind: "observation"` — a DOSE-CONTEXT source value (`DOSE_CONTEXT_OBSERVATION_PARAMETERS`: today only `cmax`). A peak concentration means nothing without the dose, regimen, formulation, population and statistic behind it, so each entry is ONE cohort's reading carrying that context as structured fields. There is no drug-level value (the headline is a per-dose summary Kinetix derives at read time), so the row is retired by one live entry. Send the Cmax payload in §5 (**Cmax — a reading with its dose context**), and read that section before you open the paper: what to capture decides which table you read.

  **Both writes are FULL REPLACEMENT, and neither read body is a legal write body.** This is the most destructive mistake available in this lane, so it gets its own procedure.

  *Read both areas with one call.* `GET /api/drugs?id=<drugId>` carries `drug.metabolism` and `drug.receptorTargets`. (`GET /api/drug-metabolism?drugId=` returns the same box under a top-level `metabolism` key; `/api/drug-receptor-targets` is **PUT only** and answers a GET with 405.)

  *Then REMAP — never post a read body back unchanged.* Both write schemas ignore keys they do not know and default every collection to `[]`, so a body whose keys do not line up **validates cleanly as "replace all of it with nothing"**. `{ "metabolism": … }` straight from the GET is exactly such a body: `metabolism` is not a write key, so it is dropped and all four collections default empty. Nothing rejects it, nothing warns, and approving the proposal deletes the drug's routes, metabolite edges and mechanisms.

  `PUT /api/drug-metabolism?drugId=` takes `{ profile, routes, metabolites, precursors }` — all four every time, since an omitted one is an empty one:

  | write key | build each from `drug.metabolism` | notes |
  | --- | --- | --- |
  | `profile` | `{ "evidenceNote": metabolism.evidenceNote }` | the note is top-level on the read and nested on the write |
  | `routes[]` | each `routes[]` entry, keeping `kind`, `enzymeId`, `label`, `fraction`, `note`, `referenceIds` | drop `id`, `enzyme`, `sortOrder` |
  | `metabolites[]` | each `metabolites[]` entry, keeping `metaboliteName`, `metaboliteDrugId`, `conversionFraction`, `activity`, `evidenceNote`, `referenceIds` | drop `id`, `parentDrugId`, `sortOrder`, `drug` |
  | `precursors[]` | `{ "precursorDrugId": <the entry's `parentDrugId`>, … }` plus `conversionFraction`, `activity`, `evidenceNote`, `referenceIds` | **the one real remap.** A precursor is a metabolite row read from the other end, so its `parentDrugId` is the precursor's drug id and its `metaboliteName` names *this* drug, not the precursor. Copying `metaboliteName` across writes the wrong substance |

  `PUT /api/drug-receptor-targets?drugId=` takes one write key, `mechanisms` — the body is `{ "mechanisms": [ … ] }`. Build each entry from a `drug.receptorTargets[]` entry, keeping `receptorTargetId`, `interactionType`, `tier`, `affinity`, `potency`, `efficacy`, `ki`, `ic50`, `ec50`, `emax`, `selectivityRatio`, `assaySpecies`, `referenceIds`, `evidenceNote`; drop `id`, `drugId` and the hydrated `target` object. `receptorTargets` is not a write key — sending the read array under its own name replaces every mechanism with nothing.

  One thing no read exposes: the metabolism **profile's** `referenceIds`. The drug-page editor has the same blind spot, so a full replacement written from a read drops them whoever sends it. Send `profile` with the `evidenceNote` you read and nothing else, and say in `editSummary` that the profile's own citations were not visible to you, so a reviewer can restore them.

  *Check your own body before sending it.* Count the routes, metabolite edges and mechanisms you read, and confirm the body you are about to PUT carries at least that many. A full replacement that shrinks a section is either a deletion you meant or a remapping mistake, and only one of those is ever what this lane is for.

  A contributor-tier write of either is queued as a pending edit (`metabolism` / `receptor_targets`) rather than applied, so the gap stays open in the catalogue until a reviewer approves it — the queue already knows that and stops serving the pair while your proposal is pending. One proposal per area per drug: filing a second while the first waits means whichever is approved last silently overwrites the other.

  Do not answer a `declaration` row with a numeric value or a `value` row with a `categoricalValue`: the endpoint refuses the mismatch, and the cycle is spent. A declaration is retired by ONE cited entry, so a row that keeps reappearing after you landed one means the entry did not stick — say so rather than filing it again.

  **A declaration is a scientific claim about mechanism, not a default to be restated.** Only assert an axis a source actually supports — a paper that fits a two-compartment model, reports capacity-limited elimination, or characterises a controlled-release input. The derivation already assumes linear one-compartment first-order where nothing is declared, and says so in the disclosure; re-asserting that assumption with a weak citation converts a disclosed assumption into a false claim of evidence and is worse than leaving the axis open. If the literature does not say, log the absence (§8) and move on.

  The core set and its priority order are `CORE_COVERAGE_PARAMETERS` in `src/lib/parameterApplicability.ts`, the declaration set is `MODEL_DECLARATION_PARAMETERS` in the same file, the dose-context observations are `DOSE_CONTEXT_OBSERVATION_PARAMETERS` there too, and the coverage areas are `DRUG_COVERAGE_AREA_IDS` in `src/lib/drugCoverageAreas.ts`; the endpoint reads all four lists directly, so this prompt does not restate them. Declarations rank behind the whole core set for a given drug — every model family needs the measured numbers too — the coverage areas rank behind both, and the observations rank last, so you will normally reach any of them only under a focus or a priority flag that asks for them. Both are legal targets for an admin's focus config and for a moderator's `parameter_priority_flags` row, so a flagged `metabolism` or `pharmacodynamics` reaches you through tier 0 exactly like a flagged parameter. Reread `DRUG_PARAMETER_IDS` in `src/lib/drugParameters.ts` each cycle; if a parameter has been renamed or removed, stop and record a blocker rather than inventing an ad-hoc key. `postmortemRedistribution` is deliberately not core coverage — it stays in scope for editor/admin flags, discussion-sweep follow-up, and tier C.

  **Why the endpoint and not a gap scan of your own.** A plain "no value stored" scan has no memory, so a pair that _cannot_ be filled sits at the head of the queue and is re-selected every hour, forever. That is not hypothetical: benzoylecgonine's `bioavailability` was reported unfilled on every cycle for weeks. It is a cocaine metabolite — nobody administers it, absolute bioavailability needs an administered dose, and no study will ever exist; being a component of a screening method sorted it ahead of every other candidate. The endpoint applies three exclusions the bare scan lacks:

  - **Not applicable by substance class** — `bioavailability` and the dose parameters need a dose *of that substance*, so they are undefined for a substance whose `substance_class` is `metabolite` or `endogenous`. Screening panels are full of such analytes. `tmax` is **not** in that set even though it looks like it should be: a metabolite's time to peak is measured after the parent is dosed and is a routine published endpoint, so it stays real work.
  - **Not applicable by explicit marker** — an editor has recorded this specific pair as an undefined quantity (`/api/drug-parameter-applicability`).
  - **Recently searched and empty** — an exhaustive search logged `concordance='absent'` within the last `ABSENT_RECHECK_DAYS`. A cooldown, not a retirement: literature that does not exist today may exist next year.

  The `suppressed` array reports what each exclusion held back, as `{ reason, count }` over `not_applicable_marker`, `substance_class` and `absent_cooldown`. Read it, do not act on it — it is there so a queue that has gone quiet can be told apart from one that is hiding real work. If a count looks wrong (a whole popular drug's core coverage suppressed, say), say so in your end-of-cycle paragraph rather than working around it.
- **B. Stalest verified data.** From `verification_log`, pick the (drug, parameter) pair with the oldest `verified_at` (or never logged), restricted to non-null values.
- **C. Remaining parameter work.** After flags and core coverage, continue through the rest of the parameter registry as already laid out in this file: under-filled values and stale verification rows.

**Under-corroborated values are real work, not "done".** A parameter that holds a value but rests on **only one or two references** is under-corroborated — treat it like a gap, not a settled fact. When such a parameter surfaces in any tier above (a thin-referenced flagged parameter in A0, a thin core parameter in A, a thin stale row in B), the productive move is to **widen the literature search and attach additional independent sources** (§5 "deepen the evidence"), not to re-post a verification comment. Prefer a parameter you can strengthen from two sources to three over one where a "reviewed, nothing to add" note is the only available outcome.

---

## 5. Writing rules — drug parameters

- **Which endpoint — decide this first.** A parameter marked `summarizable` in
  `src/lib/drugParameters.ts` (half-life, Vd, F, protein binding, B/P, Tmax, pKa,
  logP/logD, clearance, C/P, every dose range, every concentration band, the
  detection windows) has **no authored value**. What the drug page shows is a
  recomputed aggregate of its per-source readings, so you record **what each
  paper reported** as a source value — `POST /api/parameter-entries` — and the
  displayed value follows. `PUT /api/drug-parameter` refuses these outright with
  HTTP 409 `parameter_entry_backed`, whether or not the parameter already has
  readings; do not retry it with a different payload. The endpoint still owns the
  parameters that are genuinely authored: `analyteStability` and the identity
  metadata (names, aliases, `molecularWeight`, `pubchemCid`). (`loq`/`lod` are
  retired outright — an analytical limit belongs to a validated method in a
  laboratory, and Kinetix carries it per analyte per method.)
- **Model-structure axes are entry-backed too, though NOT `summarizable`.**
  `dispositionModel` / `eliminationModel` / `absorptionModel` (CV-1b) are the
  drug's PK model shape, asserted with a citation rather than aggregated. They go
  through `POST /api/parameter-entries` like a source value — `PUT
  /api/drug-parameter` refuses them with the same 409 `parameter_entry_backed`
  (the routing test is `parameterIsEntryBacked`, = `summarizable` OR
  model-structure) — but they carry a **categorical** payload, not a numeric one:
  `{ drugId, parameter, categoricalValue, unit: '', citationId }`, where
  `categoricalValue` is one of the axis's allowed values (`dispositionModel`:
  `one-compartment` / `two-compartment`; `eliminationModel`: `first-order` /
  `michaelis-menten` / `clv-structural`; `absorptionModel`: `bolus` /
  `iv-infusion` / `first-order` / `zero-order` / `mixed` / `transit`). No
  `low`/`high`/`median`, no `centralValue`/`centralStatistic`/`intervalKind`, no
  `unit` (send `''`), no `matrix`/`scenario`/`qualifier` — those are rejected for
  a categorical entry.

  **Disposition and elimination are drug-level; absorption is per route.**
  `absorptionModel` is `routeOptional` (CV-2c-4a): add `route` when the source
  describes one administration route, and omit it only when the source is
  stating the drug's overall input shape. An oral first-order absorption and an
  IV bolus are two declarations on one drug, not a contradiction to be averaged
  — the per-route derivation reads them separately. The route vocabulary is
  kinetics-core's `ROUTE_IDS`, enforced by the write schema and a DB CHECK, so
  an invented route id is refused rather than stored.

  A metabolite or endogenous analyte has a disposition and an elimination but no
  absorption: nobody administers it, so `absorptionModel` and `ka` are refused
  for it on the same substance-class barrier as `bioavailability`. Declare the
  two it does have and leave the other two alone.
- **`ka` is the route-scoped number those axes need (CV-2c).** Also entry-backed
  and not `summarizable`, but NUMERIC, not categorical: `{ drugId, parameter:
  'ka', centralValue, centralStatistic, unit: '1/h', route, citationId }` (a
  range is fine — `low`/`high` with `intervalKind`, instead of or alongside the
  centre; see "Say what the number is" below). `route` is **required**: there is no
  drug-level `ka`, because an oral absorption rate is not an insufflated one.
  Publish it in `1/h`; the bounds are 0.001–100.

  A missing `ka` is not always a gap worth filling: the derivation infers one
  from a route-scoped `tmax` when the drug has an elimination rate (CV-2c-6), and
  an inference caps the derived model's grade. A cited `ka` is strictly better
  than an inferred one, but a cited route-scoped `tmax` is the cheaper win when
  the literature gives you one and not the other — and it feeds the route
  attribution as well.
- **Source values (`POST /api/parameter-entries`).** One row per source per
  parameter: `{ drugId, parameter, low?, high?, centralValue?, centralStatistic?,
  intervalKind?, median?, qualifier?, unit, matrix?, scenario?, n?, comments?,
  quote, citationId, editSummary?, submitForReview? }`. At least one of
  `low`/`high`/`centralValue` is required; a reported centre goes in
  `centralValue` with its `centralStatistic`, and `median` is reserved for a
  reported median (see "Say what the number is" below). `unit` must be one of the
  parameter's own entry units. A weight-normalized unit (`clearance`'s
  `L/h/kg`/`mL/min/kg`, dose's `mg/kg`/`mg/kg/day`) and its absolute
  counterpart are separate, non-interconvertible families — Kinetix cannot
  rescale between them, since no entry carries a body weight. Convert to the
  absolute unit yourself, from a genuine per-subject pairing (one subject's
  own weight and own per-kg value), only for a **systemic** clearance
  reported per kg — a single multiplication by weight in kilograms, and a
  real reconstruction of that subject's own absolute clearance. Never convert
  `CL/F` (apparent, oral-route clearance divided by an unknown
  bioavailability): multiplying by weight cancels the `/kg` but not the `/F`,
  so the result is still apparent clearance, not the systemic `L/h`/`mL/min`
  it would be pooled as, and the two can differ by a factor of
  bioavailability. Convert only when the source states or the design implies
  genuine systemic clearance (an IV arm, or `CL/F` already corrected for a
  known `F`); leave a `CL/F` reported per kg in its per-kg unit, unconverted.
  Convert the weight to kg first if the source reports it in pounds or grams
  (a US-cohort or neonatal study routinely does) — multiplying by the raw
  number off by a factor of 2.205 or 1000 is worse than not converting at all
  — and name that unit conversion alongside the clearance derivation. Never
  convert a
  dose reported in `mg/kg` or `mg/kg/day`. `mg/kg/day` cannot reach the
  canonical `mg` by weight alone — that only reaches `mg/day`, itself outside
  the convertible family. `mg/kg` reaches `mg` arithmetically, but the number
  is almost always a prescribed regimen (a pediatric dose, an induction dose),
  not a measured absolute quantity — multiplying it by one subject's weight
  produces a mass that encodes that subject's body size, not the drug's dose,
  and submitting it as though it were a general absolute dose skews the
  aggregate. Submit both as reported; they stay out of the aggregate, as
  documented. Name the weight and derivation in `comments`. Never multiply a
  cohort-level summary (a mean or median per-kg value) by a mean/median sample
  weight — the product of means is not the mean of products, and it
  manufactures an absolute value the source never reported. Submit the per-kg
  unit in every other case.

  A derived value has no sentence stating it, so its `quote` (below) must give
  the source's own words for both operands — the subject's per-kg value and
  the subject's weight — never a restatement of the computed number. When more
  than one subject **in the same arm/context** is paired this way, that is
  still one row, not one per subject — `entryWeight` weights a row by its `n`,
  and a row per subject would let one paper outweigh every other source. A
  paper with more than one arm (healthy vs renal-impaired, two dose groups) is
  still one row per arm, exactly as for any other reading — never combine
  subjects from different arms into one row's median, which would publish a
  synthetic mixed-cohort value. Derive every paired subject's absolute value
  within an arm, then submit one row per arm: the median as `centralValue` with
  `centralStatistic: "median"` (and `low`/`high` with `intervalKind: "range"` for a
  spread) across that arm's computed values, `n` set to the count actually
  paired in that arm. `comments` has a 2000-character limit a large arm's
  per-subject pairs can exceed: list every pair only while it comfortably
  fits, and past that name the calculation method and a locator instead — in
  Norwegian, since a stored `comments` is rendered verbatim (e.g. "beregnet
  fra hver av n=24 forsøkspersoners egen vekt og kg-normerte clearance,
  tabell 2") — rather than transcribing every value and having the row
  rejected. `quote` has no such fallback: it has its own 1000-character limit
  and must stay **verbatim** source words, so a locator is not evidence there
  — when the operands for every paired subject do not fit verbatim within it,
  do not derive the absolute value: submit the per-kg reading as the source
  reports it, with the sentence or table row that states it as `quote`. Never
  substitute authored text, and never leave `quote` absent — an unquoted
  calculation-driving proposal is refused (§1 hard rule 11). `matrix` is required exactly when the parameter is
  matrix-relevant and rejected otherwise, and `scenario` likewise for the five
  interpretive concentrations (study context goes in `comments`, never in
  `scenario`). `qualifier` is a comparison operator (`<`, `>`, `≤`, `≥`) marking a
  censored threshold and takes a single value — a derivation, population, route or
  caveat written there is rejected by the schema and belongs in `comments`.

  **Say what the number is — on every parameter.** Send the centre the paper
  reports as `centralValue` with `centralStatistic` naming it
  (`arithmetic_mean` / `geometric_mean` / `median` / `single_subject` /
  `unknown`), and say what `low`/`high` are with `intervalKind` (`sd` / `sem` /
  `ci95` / `iqr` / `range` / `unknown`; required whenever bounds sit beside a
  `centralValue`), all at the top level of the body. A
  mean never goes in `median`: "t½ 0.54 (0.12) h, mean (SD)" is
  `centralValue: 0.54, centralStatistic: "arithmetic_mean", low: 0.42,
  high: 0.66, intervalKind: "sd"`. `median` is accepted only as shorthand for
  a reported median. SD/SEM bounds are symmetric around the centre. A censored
  threshold keeps its `qualifier` + single-value shape and takes no statistic.
  Only Cmax takes the dose fields described below. An update replaces the
  whole reading: resend all three when editing a labelled entry, or they are
  cleared, exactly as an omitted `median` is. One
  `citationId` per row — a reading belongs to the paper that
  reported it, so N papers means N rows, not one row with N citations. The same
  read-in-full reference gate applies (`reference_not_judged`). As a contributor
  each row queues a `param_entry` pending edit.

  **Formulation and population — `tmax`, `ka`, `bioavailability`,
  `absorptionModel`.** These may also carry `releaseProfile`, `physicalForm`,
  `doseRegimen`, `doseIntervalHours`, `pkPopulation` and `populationQualifier`
  (the Cmax vocabularies, `src/lib/entryDoseContext.ts`) at the top level of the
  body; every other dose field is still refused on them. Set them when the
  value is for an extended-release product, a depot, a repeated regimen or a
  special population — an OPANA ER Tmax is `releaseProfile: "modified"`, not a
  bare oral Tmax; a weekly and a monthly depot differ in `doseIntervalHours`
  (168 vs ~720) — and only as far as the source says: a label that names no
  population gets no `pkPopulation`. A `modified` or special-population entry
  is stored and listed but kept out of the pooled value. A PATCH restates them
  like `route`: leave one out and it is cleared.

  **`quote` — the sentence you read the value off.** Copy the source's own
  words: the sentence, table cell or figure caption the number comes from,
  verbatim, not your paraphrase of it and not a restatement of your conclusion.
  It is stored on the entry (`parameter_entries.source_quote`) and travels with
  the proposal for every reviewer to check.

  This is not bookkeeping. Citing the right document is not the same as reading
  the right number out of it: a label reporting a median Tmax of 2 h for the
  fasted single-dose condition may also say "1 hour" elsewhere about the
  food-effect profile, and a proposal citing that label for a 1 h median is
  wrong while looking entirely well-sourced. That exact proposal collected two
  independent peer approvals. With the sentence recorded, the check stops being
  "re-derive this from the paper" and becomes "does this text say *median*, and
  does it say *this number*?" — which a reviewer at any tier can actually do.

  So quote the line that states the value **for the condition you are claiming
  it for**. If the sentence you can quote does not say what you are about to
  submit, that is the finding: submit what the sentence supports, or narrow the
  claim until it matches, rather than quoting a near-miss and letting review
  sort it out.

  **It is required, not optional** (§1 hard rule 11). A proposal for a
  calculation-driving (entry-backed) parameter without a quote is refused at
  submission with `source_quote_required` (HTTP 400). Add the sentence and send
  it again in the same cycle. One already queued without it is returned to you
  with a note starting `[source quote missing — returned automatically]` (§2.C).

  Where it goes — only here, never in `comments` or `editSummary`:
  - a new source value: `quote` in the `POST /api/parameter-entries` body;
  - an update to a source value: `quote` in the `PATCH` body (omit it only when
    the stored quote still states the reading you are sending);
  - an authored parameter (`PUT /api/drug-parameter`, which takes no
    entry-backed parameter): `sourceQuote` in the body. It is not refused
    without one, but add it whenever the source states the value.

  What counts as a quote:
  - the sentence that states the number, e.g. "Mean terminal half-life was
    7.3 h (range 5.8–9.1) in healthy adults after a single IV dose.";
  - a table row, copied with enough of its header to show what the number is,
    e.g. "Table 2 — Oral clearance (CLo = D/AUC), dose 1: 10.4; 15.0; 15.8 …
    mL/min/kg";
  - a figure caption, when the value is printed in it;
  - for a value the authors **fixed** in their model (a popPK `ka` taken from
    earlier work, say), the sentence in the paper you read that states the
    fixed value, e.g. "ka was fixed at 0.778 h⁻¹ based on previous studies".
    Say in `comments` that it was fixed, not estimated.

  What does not count: your paraphrase or conclusion, a locator ("see table 2"),
  a pointer to the comments, or a sentence from a paper you did not read in
  full. If the only source stating the value is one you could not read in
  full, you cannot quote it, so do not submit the value: find a source you can
  read, or leave the parameter for a later cycle.

  **Two or more independent papers
  per parameter** is the target: a pool of one has no spread to show and reads as
  thinly established.
- **Cmax — a reading with its dose context (`fill_kind: "observation"`).**
  `cmax` is entry-backed but NOT `summarizable`, and it is the one parameter
  whose entry carries **structured dose context**. A raw peak concentration
  cannot be compared with another until Kinetix knows the dose, route,
  formulation, meal state, regimen, population and statistic behind it, so
  those go in their own fields rather than in `comments`. The drug page's
  per-dose headline is derived from them at read time: a field you leave out
  keeps the reading visible and excludes it from that headline with a named
  reason, whereas a field you guess is pooled as though it were fact.
  `PUT /api/drug-parameter` refuses `cmax` with 409 `parameter_entry_backed`,
  like every entry-backed parameter.

  Send `POST /api/parameter-entries` with the source-value fields above
  (`drugId`, `parameter`, `unit`, `matrix`, `route`, `n`, `quote`,
  `citationId`, `comments`, `editSummary`) plus the dose-context fields,
  **all at the top level of the body** (there is no nested `doseContext`
  object on this endpoint):

  ```json
  {
    "drugId": 412, "parameter": "cmax",
    "valueBasis": "concentration",
    "centralValue": 84, "centralStatistic": "arithmetic_mean",
    "low": 70, "high": 98, "intervalKind": "sd",
    "unit": "ng/mL", "matrix": "plasma", "route": "oral", "n": 12,
    "doseValue": 2, "doseUnit": "mg",
    "doseBasis": "salt", "doseSaltForm": "hydrochloride",
    "doseRegimen": "single",
    "releaseProfile": "immediate", "physicalForm": "tablet_capsule",
    "prandialState": "fasted",
    "coadministrationState": "monotherapy",
    "pkPopulation": "healthy_adult",
    "quote": "<the table cell or sentence, verbatim>",
    "citationId": 9876,
    "editSummary": "Cmax=84 ng/mL (gj.snitt ± SD), 2 mg peroralt, enkeltdose, fastende, friske voksne; PMID <…>"
  }
  ```

  **The rule that governs every field below: record what the paper states,
  and omit what it does not.** Leaving a field out, or sending the list's
  `unknown` / `unspecified` member, is the *correct* answer when the source is
  silent, and not a gap for you to fill from judgement. Do not infer a salt
  form from the product name, "fasted" from "healthy volunteers", "healthy
  adult" from the absence of a disease, or "immediate release" from "tablet".
  If a later reader wants the missing context, they can read the paper; an
  invented value cannot be told apart from a read one once stored.

  What to capture, in the order you will meet it in a PK table:

  1. **The reported statistic.** `centralValue` is the centre the paper
     reports and `centralStatistic` names it: `arithmetic_mean` /
     `geometric_mean` / `median` / `single_subject` / `unknown`. A mean must
     never go in `median`. The `median` field is accepted only as shorthand
     for a *reported median*, and Kinetix stores it as
     `centralStatistic: "median"`. Dispersion goes in `low`/`high`, with
     `intervalKind` naming it: `sd` / `sem` / `ci95` / `iqr` / `range` /
     `unknown`. For `sd` and `sem`, the bounds are the centre minus and plus
     the dispersion, so they are symmetric around `centralValue`: a paper's
     "84 ± 14" is `low: 70, high: 98`, never `low: 14`. A range reported
     without a centre is `low`/`high` + `intervalKind: "range"` with no
     `centralValue`. A **censored** result (`< 5 ng/mL`) is `qualifier: "<"`
     + `centralValue: 5`, with no `centralStatistic`, no `intervalKind` and no
     bounds, because a threshold is not an estimate of anything.
  2. **What the number is.** `valueBasis` is required. It is
     `"concentration"` for an ordinary Cmax, whose `unit` is a concentration
     (`mg/L`, `µg/mL`, `ng/mL`, `µg/L`, `ng/L`, `mg/dL`, `mmol/L`, `µmol/L`,
     `nmol/L`). It is `"dose_normalized"` only when the paper itself reports
     Cmax per dose, with a per-dose unit such as `ng/mL/mg` or
     `µg/L/(mg/kg)`. **Never divide by the dose yourself.** Kinetix derives
     the per-dose value, and a pre-divided number stored as `concentration`
     would be divided twice.
  3. **The dose.** Give either `doseValue`, or `doseLow` + `doseHigh`, never
     both; a range whose ends are equal is a `doseValue`. Add `doseUnit` from
     `µg` / `mg` / `g` / `µg/kg` / `mg/kg`. A `concentration` reading must
     carry its dose. State the dose **per administration**: `mg/day` is a
     rate, not a dose, and is refused. A weight-normalized dose stays as
     reported (`mg/kg`), and must never be multiplied by a body weight. If
     and only if the paper says what the mass is a mass *of*, add
     `doseBasis` (`active-moiety` / `parent` / `salt` / `free-base`), and
     with `salt` also `doseSaltForm` (≤60 chars, e.g. `"hydrochloride"`). A
     cohort dosed at variable amounts, whose paper offers a "typical" or
     representative dose, is a `doseLow`–`doseHigh` range. The representative
     figure goes in `comments`, where nothing can normalize by it.
  4. **Route and formulation.** `route` is one of `ROUTE_IDS` (`oral`,
     `intranasal`, `iv`, `im`, `subcutaneous`, `sublingual`, `buccal`,
     `rectal`, `transdermal`, `inhalation`, `other`). A subcutaneous depot
     is `subcutaneous` and a patch is `transdermal`, never `other`. For `iv`, add `ivInputMode` (`bolus` / `infusion` /
     `unknown`), and for an infusion `administrationDurationMin`. Add
     `releaseProfile` (`immediate` / `modified` / `not_applicable` /
     `unknown`) and `physicalForm` (`tablet_capsule` / `solution` /
     `suspension` / `other` / `unknown`). An IV solution is
     `not_applicable` + `solution`, and an IM depot is `modified` +
     `suspension`.
  5. **Meal state.** `prandialState` is `fasted` / `fed` / `unspecified`, and
     matters for oral dosing. "Unspecified" is the answer whenever the methods
     section does not say.
  6. **Regimen and the dose the peak followed.** `doseRegimen` is `single` /
     `multiple` / `steady_state` / `unknown`. Use `doseIntervalHours` for a
     repeated regimen (never with `single`). For `multiple`, use
     `doseNumber` (which dose the peak followed, counting from 1) and
     `regimenDurationHours`. Use `priorDosingRegular` (`true` / `false`) for
     `multiple` or `steady_state` when the paper says whether the preceding
     doses were regular.
  7. **Population.** `pkPopulation` is `healthy_adult` /
     `patients_unspecified` / `hepatic_impairment` / `renal_impairment` /
     `metabolizer_phenotype` / `paediatric` / `elderly` / `pregnancy` /
     `other` / `unknown`. `populationQualifier` (≤80 chars, only beside a
     population other than `healthy_adult`) names the specifics the paper
     gives, e.g. `"CYP2D6 poor metabolisers"` or `"Child-Pugh B"`.
  8. **Co-administration.** `coadministrationState` is `monotherapy` /
     `with_interacting_drug` / `unknown`. With `with_interacting_drug`, add
     `interactingDrugId` (the Kinetix drug id of the other substance).
  9. **Who was dosed.** `administeredDrugId` names the substance that was
     given. **Omit it when the entry's own drug was given**: the endpoint
     stores that self-reference for you. For a **metabolite's Cmax**, file the
     entry against the metabolite (`drugId` = the metabolite) and set
     `administeredDrugId` to the parent that was dosed. Benzoylecgonine
     measured after cocaine is `drugId: <benzoylecgonine>`,
     `administeredDrugId: <cocaine>`. The dose fields then describe the
     *cocaine* dose, and `doseBasis` is about the cocaine mass. The
     metabolite's `drug.metabolism` precursors (`GET /api/drugs?id=`) carry
     the parent's id as `parentDrugId`; otherwise look the parent up by name
     (`GET /api/drugs?q=`). If the parent is not in Kinetix, log the reading
     as a blocker rather than filing it with the metabolite as its own dose.

  **One arm per entry.** Two dose levels, single-dose vs steady state, fed vs
  fasted, or an interaction arm are separate entries, each with its own
  context, and each quoting its own table cell. Never average arms, and never
  submit a paper's pooled-across-doses figure as though it were one dose.
  Prefer an observed Cmax (read off the concentration data) to a
  model-predicted one. Say which you have in `comments` when the paper
  reports only a fitted value.

  **Never reconstruct context from prose you did not read in the source.** In
  particular, no backfill, yours or anyone's, may parse a dose out of an
  existing entry's `comments`: a dose inferred from prose cannot be told
  apart, once stored, from one read off a table. Context comes from the
  paper, at the time you read the paper.

  Where Cmax and dose disagree with the endpoint (a symmetric-SD violation, a
  `doseSaltForm` without `salt`, a `doseNumber` on a single dose), the 400
  names the rule. Fix the payload to match what the paper says. Do not drop
  the field to make the error go away unless the paper genuinely does not
  state it.
- **Payload shape:** `NumericRange` JSONB — `{ min?, max?, mean?, median?, unit, qualifier?, note? }`, where `qualifier` is ONLY a comparison operator (`<`, `>`, `≤`, `≥`) marking a censored threshold — every population/route/derivation caveat goes in `note`. The former standalone `value` field was split into `mean` and `median` (legacy single values were migrated into `median`, which is also the preferred representative scalar). Bounds, units, and `requiresMinMax` are defined per parameter in `src/lib/drugParameters.ts:1-223`. Submit values that pass the per-parameter zod schema; the API will reject otherwise (`api/drug-parameter.ts:99-109`).
- **Submission (authored parameters only — see the routing rule above):** `PUT /api/drug-parameter?drugId=<id>&parameter=<paramId>` with body:
  ```json
  {
    "value": { "min": …, "max": …, "unit": "h", "note": "voksen IV" },
    "referenceId": <primaryCitationId>,
    "referenceIds": [<primaryCitationId>, <additionalCitationId>, …],
    "sourceQuote": "Mean terminal half-life was 7.3 h (range 5.8–9.1) in healthy adults after a single IV dose.",
    "editSummary": "sources=N (P primary, R label); concordance=strong; population=adult healthy IV"
  }
  ```
  `sourceQuote` is the same evidence `quote` a source value carries, in the one
  place a drug-parameter value can hold it: a `NumericRange` has no field for it,
  so it rides the pending edit's `proposed_meta` instead of the value. Quote the
  primary citation's own words for the value you are submitting. Authored
  parameters sit outside the consensus quote gate (that gate covers the
  entry-backed parameters, which this route refuses), so a missing
  `sourceQuote` is not refused — but it is what lets a verifier check the
  value against the paper in seconds, so send it.

  `referenceId` is **required** by `updateDrugParameterSchema` (`api/_lib/schemas.ts:45-51`); set it to the primary/strongest citation. `referenceIds` is optional but should list every citation backing the value (with the primary first). As a contributor this auto-creates a `pending_edits` row with `editType='parameter'` (`api/drug-parameter.ts:114-134`). **Reference gate:** every resolvable citation in `referenceIds`/`referenceId` must already have a read-in-full paper review (§11, §1 hard rule 10) or the PUT is rejected with `reference_not_judged` (HTTP 400). Submit those reviews earlier in the same cycle; `freetext` citations are exempt.
- **Verification outcome branching:** every comment in this section goes to the **parameter-specific** thread (`parameter=<paramId>`).
  - **Under-referenced or flagged parameter → deepen the evidence before you settle (do not leave a filler note).** Before treating a parameter as "verified, nothing to do", count the references currently backing the live value (its `referenceIds`); a flagged parameter (§3 A0) always qualifies regardless of count. If the value rests on **only one or two sources**, this cycle's job is to *strengthen the evidence base*, not to post a comment. Run The Method (§4) as a fresh, wider literature search aimed specifically at **additional independent primary sources** (other populations, routes, matrices, eras; regulatory labels; the sources the existing citations themselves cite):
    - **Found new corroborating source(s)** → attach them: a source value per paper (`POST /api/parameter-entries`) for a source-value-backed parameter, or the same-value references-refresh `PUT /api/drug-parameter` for an authored one (the "value unchanged" branch below), and record any genuinely new context (population/route/matrix variability, evidence quality, why sources disagree) in the source value's own fields and `comments`, where it travels with the number. Interpretation never goes in a free parameter comment.
    - **Found nothing new after a real search** → post the terse "reviewed, nothing to add" note below. Do **not** manufacture a mildly-relevant background remark to fill the slot — an unsourced contextual musing on a parameter thread is exactly the filler this rule exists to eliminate.
  - **No prior value, sources found** → submit pending edit per above.
  - **Prior value, new research since last `verification_log.verified_at`, value should change** → submit pending edit; the `editSummary` must state "erstatter tidligere verdi <old> basert på <new PMID>; <bekrefter|utfordrer> tidligere evidens".
  - **Prior value, new research since last verified, value unchanged** → **attach the new corroborating source(s) to the parameter**, then post a one-sentence parameter-thread comment naming them. Attaching is the whole point: creating a citation row with `POST /api/references` alone leaves it an **orphan** (issue 304) that no reader ever sees on the parameter — `api/_lib/citation-usage.ts` only surfaces a citation once a `drug_parameter_revisions` row anchors it, which is exactly why a discussion can cite a PMID while the parameter still shows no reference. So: create the citation row (`POST /api/references`), give each resolvable source its read-in-full paper review (§11, reference gate), then anchor it. **For a source-value-backed parameter** that means one `POST /api/parameter-entries` row per paper carrying its reading and its `citationId` — the aggregate absorbs the new reading, so "value unchanged" is an outcome you observe rather than one you assert, and the rest of this bullet (the references-refresh merge) does not apply. **For an authored parameter** submit a **references-refresh parameter update** — `PUT /api/drug-parameter?drugId=<id>&parameter=<paramId>` carrying the **same value** and the **new** citation id(s) in `referenceIds` (strongest new source as `referenceId`). Cite only the new source(s), not the parameter's older references — re-listing legacy ids that predate the reference gate would trip `reference_not_judged`. When the value is unchanged, `PUT /api/drug-parameter` **merges** your submitted references with the parameter's current (latest-revision) set server-side (`api/drug-parameter.ts`), so the older citations are retained automatically and the parameter ends up backed by the union of both — you never need to (and must not) re-list them. (This merge is what prevents a references-refresh from silently dropping the citations it omitted; a genuine value change still replaces the reference set, since the old sources backed the old value.) The `editSummary` must say the value is unchanged, e.g. `kilder=+1 (1 primærstudie); verdi uendret; legger til bekreftende kilde PMID <…>; konkordans=<…>`. As a contributor this auto-queues one `parameter` pending edit (no value change, references-only) for review — that is intended, not noise.
  - **Prior value, no new research since last verified, and the reference base is already adequate (≥ 3 independent sources, not flagged)** → post a terse parameter-thread note that simply records the review and states there is nothing to add, e.g. `Gjennomgått YYYY-MM-DD; ingen ny primærevidens siden <last_verified_date>; verdien og kildegrunnlaget står — ingenting å tilføye.` No pending edit, no background essay. If the reference base is thin or the parameter is flagged, you do **not** land here — take the "deepen the evidence" path above first.
- **Comment style — keep it short and scannable.** Parameter discussions are read in a small modal next to the parameter, not as a research log. Every comment you author must obey:
  - **≤ 60 words** (3 short sentences max). If you cannot say it in 60 words, you have not finished the analysis.
  - Norwegian, declarative, no filler ("Søkt på …", "Overflater konsultert …", "Concordance: …" lists are forbidden in comment bodies).
  - State the **conclusion first**, then ≤ 2 source citations as PMID/DOI/URL, then a one-clause reason if needed.
  - The full search trail (surfaces hit, queries, dead-ends) goes into `verification_log.agent_notes` (§8) — **not** into the discussion comment.
  - **No filler comments.** A parameter comment must be one of: (a) a verification conclusion with ≤ 2 source citations, (b) the terse "reviewed, nothing to add" note (`Gjennomgått …; ingenting å tilføye.`), or (c) a reconciliation of disagreeing literature that names its sources. A mildly-relevant, unsourced background remark — posted only so the cycle emits an artifact — is **not** a permitted outcome. Real context goes into the source value's fields and `comments` (above); if there is genuinely nothing to say and nothing to strengthen, log a `no_change` row (§8) instead of typing prose.
  - Good: `Vd ikke funnet i humane PK-studier; PMID 29462364 og 20814350 rapporterer kun Cmax/Tmax/t½ for BZE. Konkordans: fraværende.`
  - Bad: a 200-word recap that lists every PubMed query, every PMC article id, and every blocked DrugBank URL.
- **Edit summary template (mandatory, Norwegian):**
  `kilder=<N> (<P> primærstudier, <R> labels/regulatorisk, <S> sekundære); konkordans=<sterk|moderat|svak>; populasjon=<…>; rute=<…>; formulering=<…>; uteliggere=<ingen|kort beskrivelse>`
