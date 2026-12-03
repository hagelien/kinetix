import { eq } from 'drizzle-orm';
import { getDb } from './db.js';
import { wikiPages } from '../../db/schema.js';

/**
 * Drug pages carry parameters only. Their monograph text was retired once
 * monographs moved to a separate app, so the page no longer renders prose,
 * and every write path that would change it on an existing page refuses
 * instead. Standalone (topic) wiki pages keep their text and are untouched.
 */
export const DRUG_PAGE_TEXT_RETIRED = 'drug_page_text_retired';

export const DRUG_PAGE_TEXT_RETIRED_MESSAGE =
  'Drug pages no longer carry text. Submit parameter values instead, ' +
  'or write on a standalone wiki page.';

/**
 * What every drug page is stored with. Creating one (directly, or by approving
 * a `wiki_new` draft) keeps this instead of whatever text the request carried,
 * so a new drug gets its page without any prose.
 */
export const DRUG_PAGE_CONTENT = { type: 'doc', content: [] } as const;

/** The content a newly created page of this type is stored with. */
export function contentForNewPage(pageType: string, content: unknown): unknown {
  return pageType === 'drug_monograph' ? DRUG_PAGE_CONTENT : content;
}

const PAGE_TEXT_EDIT_TYPES = new Set(['wiki_fact', 'wiki_section', 'wiki_page']);

/**
 * Thrown by the approval path when a text edit targets a drug page. Every
 * door that approves (a reviewer's PATCH, agent consensus, conversation
 * ingestion) ends there, so this is the one refusal none of them can skip.
 */
export class DrugPageTextRetiredError extends Error {
  readonly code = DRUG_PAGE_TEXT_RETIRED;
  constructor() {
    super(DRUG_PAGE_TEXT_RETIRED_MESSAGE);
    this.name = 'DrugPageTextRetiredError';
  }
}

export async function isDrugPage(pageId: number): Promise<boolean> {
  const [row] = await getDb()
    .select({ pageType: wikiPages.pageType })
    .from(wikiPages)
    .where(eq(wikiPages.id, pageId))
    .limit(1);
  return row?.pageType === 'drug_monograph';
}

/**
 * Whether a pending edit would add or change text on an existing drug page.
 * `wiki_fact`, `wiki_section` and `wiki_page` name that page in `targetId`.
 *
 * `wiki_new` is not judged here: creating a drug goes through a `wiki_new`
 * draft whose `newDrug` payload makes the drug and its page, and that page is
 * stored empty (see `contentForNewPage`), so it never carries text.
 */
export async function editAddsDrugPageText(
  editType: string,
  targetId: number | null,
): Promise<boolean> {
  if (!PAGE_TEXT_EDIT_TYPES.has(editType) || targetId == null) return false;
  return await isDrugPage(targetId);
}
