import { sql, type SQL } from 'drizzle-orm';
import type { PgColumn } from 'drizzle-orm/pg-core';
import { drugParameterRevisions, pendingEdits, wikiPages } from '../../db/schema.js';

/**
 * Which review targets are still worth an agent's verdict.
 *
 * The review queues used to serve every row ever written, oldest first. Two
 * kinds of row can no longer change anything a reader sees, and reviewing them
 * only spends model time:
 *
 * - **A parameter revision that a newer revision of the same drug parameter has
 *   replaced.** Its value is no longer live. The peer-verification protocol
 *   treats a `drug_parameter_revision` as "an approved parameter edit (live on
 *   the drug)", and applied history is audited separately through the 5–10%
 *   sample `GET /api/agent-audit-sample` serves. In October 2026, 76–84% of
 *   revision verdicts landed on replaced revisions.
 * - **Text on a drug page.** Drug pages carry parameters only since the
 *   drug-page text was retired (`api/_lib/drug-page-text.ts`): their revisions
 *   are not shown, and the server refuses to approve a `wiki_fact`,
 *   `wiki_section` or `wiki_page` draft against one. Standalone wiki pages are
 *   unaffected, and so is `wiki_new`, which still creates new drugs.
 *
 * - **A parameter edit whose every cited paper is still awaited.** When each
 *   reference has an open PDF request and no stored PDF, somebody has already
 *   tried every lawful route to the full text and failed, so the next reviewer
 *   can only repeat that search and abstain. In the 120 days to 2026-12-03,
 *   165 of 851 access-related abstentions were cast in exactly that state.
 *   The edit comes back on its own once a PDF is stored or the request closes.
 *
 * These predicates are for the *queues* that pick what agents work on next.
 * A lookup by a known id (a case file, a reconsideration) keeps serving the
 * row, so work already in flight is not cut off.
 */

/** `wiki_pages.page_type` of a drug's own page. */
export const DRUG_PAGE_TYPE = 'drug_monograph';

/**
 * True when no newer revision of the same drug parameter exists. "Newer" is
 * ordered on `(created_at, id)`, the order the queues themselves use, so two
 * revisions written in the same instant still have exactly one live member.
 * Served by `drug_param_rev_drug_param_idx (drug_id, parameter, created_at)`.
 *
 * Use where `drug_parameter_revisions` is in the FROM clause unaliased.
 */
export function parameterRevisionIsLive(): SQL {
  return sql`not exists (
    select 1 from drug_parameter_revisions newer_rev
    where newer_rev.drug_id = ${drugParameterRevisions.drugId}
      and newer_rev.parameter = ${drugParameterRevisions.parameter}
      and (newer_rev.created_at, newer_rev.id)
        > (${drugParameterRevisions.createdAt}, ${drugParameterRevisions.id})
  )`;
}

/** Use where `wiki_pages` is joined to the revision being filtered. */
export function wikiPageIsNotDrugPage(): SQL {
  return sql`${wikiPages.pageType} <> ${DRUG_PAGE_TYPE}`;
}

/**
 * True unless the pending edit would write text onto a drug page. The edit
 * types are those of `PAGE_TEXT_EDIT_TYPES` in `drug-page-text.ts`; `wiki_new`
 * is deliberately absent.
 */
export function pendingEditIsNotDrugPageText(): SQL {
  return sql`not (
    ${pendingEdits.editType} in ('wiki_fact', 'wiki_section', 'wiki_page')
    and exists (
      select 1 from wiki_pages drug_page
      where drug_page.id = ${pendingEdits.targetId}
        and drug_page.page_type = ${DRUG_PAGE_TYPE}
    )
  )`;
}

/**
 * The same three rules for a `(target_type, target_id)` pair held in other
 * tables: disputes, adjudication cases, verdict activity. Any other target type
 * is live.
 */
export function reviewTargetIsLive(
  targetType: PgColumn | SQL,
  targetId: PgColumn | SQL,
): SQL {
  return sql`(case ${targetType}
    when 'drug_parameter_revision' then not exists (
      select 1 from drug_parameter_revisions cur_rev
      join drug_parameter_revisions newer_rev
        on newer_rev.drug_id = cur_rev.drug_id
        and newer_rev.parameter = cur_rev.parameter
        and (newer_rev.created_at, newer_rev.id) > (cur_rev.created_at, cur_rev.id)
      where cur_rev.id = ${targetId}
    )
    when 'wiki_revision' then not exists (
      select 1 from wiki_revisions wr
      join wiki_pages wp on wp.id = wr.page_id
      where wr.id = ${targetId} and wp.page_type = ${DRUG_PAGE_TYPE}
    )
    when 'pending_edit' then not exists (
      select 1 from pending_edits pe
      join wiki_pages wp on wp.id = pe.target_id
      where pe.id = ${targetId}
        and pe.edit_type in ('wiki_fact', 'wiki_section', 'wiki_page')
        and wp.page_type = ${DRUG_PAGE_TYPE}
    )
    else true
  end)`;
}

/**
 * The citations a proposal cites: `reference_ids`, or the legacy singular
 * `reference_id` when that array is empty or null. The SQL twin of
 * `effectiveProposalReferenceIds` in `src/lib/parameterEntries.ts`.
 */
function effectiveReferenceIds(referenceIds: PgColumn, referenceId: PgColumn): SQL {
  return sql`(case when coalesce(cardinality(${referenceIds}), 0) > 0
    then ${referenceIds}
    else array_remove(array[${referenceId}]::integer[], null) end)`;
}

/**
 * True unless the proposal cites at least one paper and every paper it cites
 * is awaited: an open PDF request, no stored PDF. A proposal citing nothing,
 * or citing any paper Kinetix holds or nobody has asked for, stays served.
 * Served by `pdf_requests_citation_idx` and `citation_pdfs_citation_idx`.
 */
function hasReadableSource(ids: SQL): SQL {
  return sql`not (
    cardinality(${ids}) > 0
    and not exists (
      select 1 from unnest(${ids}) as cited(citation_id)
      where exists (
          select 1 from citation_pdfs cp where cp.citation_id = cited.citation_id
        )
        or not exists (
          select 1 from pdf_requests pr
          where pr.citation_id = cited.citation_id and pr.status = 'open'
        )
    )
  )`;
}

/** Use where `drug_parameter_revisions` is in the FROM clause unaliased. */
export function parameterRevisionHasReadableSource(): SQL {
  return hasReadableSource(
    effectiveReferenceIds(drugParameterRevisions.referenceIds, drugParameterRevisions.referenceId),
  );
}

/** Use where `pending_edits` is in the FROM clause unaliased. */
export function pendingEditHasReadableSource(): SQL {
  return hasReadableSource(effectiveReferenceIds(pendingEdits.referenceIds, pendingEdits.referenceId));
}
