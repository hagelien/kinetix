import { and, eq, inArray } from 'drizzle-orm';
import { citationPdfs, citations, paperReviews, pdfRequests } from '../../db/schema.js';
import { getDb } from './db.js';
import { listEntriesForDrug, type SerializedParameterEntry } from './parameter-entries-store.js';
import { isDrugParameterId } from './drugParameterIds.js';
import { parameterIsEntryBacked } from '../../src/lib/drugParameters.js';
import { paramEntryOp } from '../../src/lib/parameterEntries.js';

/**
 * The verification packet: what a reviewer otherwise fetches one call at a
 * time before it can judge a queue item.
 *
 * A verdict on a parameter edit used to take a call per cited reference for
 * its metadata, one for its paper review, one to learn whether a stored PDF
 * exists, and one for the drug parameter's existing entries. A per-target
 * review (one fresh context per item) pays for each of those turns by
 * re-reading its whole context, so the packet hands them over with the item:
 * `GET /api/agent-verifications-queue?targetType=&targetId=&packet=1`.
 *
 * It holds only what any agent could already read on its own: public citation
 * metadata, the paper review's verdict fields (not its text — a reviewer reads
 * the paper, not another agent's summary of it), whether the full text is
 * stored or requested, and the public entry list. Never another reviewer's
 * verdict on the target, so it keeps the queue's blindness.
 */

export interface PacketReference {
  citationId: number;
  type: string;
  identifier: string;
  metadata: unknown;
  /** `citations.work_kind_status`; `conflicted` means the identifier registries disagree. */
  workKindStatus: string;
  /** The citation's paper review, without its markdown; null when none exists. */
  review: {
    id: number;
    readInFull: boolean;
    conclusionSupport: string | null;
    reviewConfidence: string | null;
    overallScore: number | null;
    updatedAt: string;
    /** Where to read the review text when it matters. */
    path: string;
  } | null;
  fullText: {
    /** A full-text PDF is stored; fetch it from `pdfPath`. */
    storedPdf: boolean;
    pdfPath: string | null;
    /** An open request for the PDF exists, so nobody has supplied it yet. */
    openPdfRequest: boolean;
  };
}

export interface VerificationPacket {
  references: PacketReference[];
  /** Referenced ids with no citation row (deleted or merged away). */
  missingReferenceIds: number[];
  /**
   * The drug parameter the item is about, with its existing entries, for a
   * parameter target. Null for any other target.
   */
  parameter: {
    drugId: number;
    parameter: string;
    /** Entry-backed parameters drive calculations; T2 owes them a flagship verdict. */
    entryBacked: boolean;
    entries: SerializedParameterEntry[];
  } | null;
  /**
   * Cited references a reviewer cannot read in full from Kinetix: no stored
   * PDF and no read-in-full review. A target whose references are all in this
   * list cannot be judged on the full text without acquiring it first.
   */
  referencesWithoutFullText: number[];
}

interface QueueItemLike {
  targetType: string;
  payload: Record<string, unknown>;
}

function positiveInt(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) && value > 0 ? value : null;
}

/** Citation ids the item cites, in the order the payload names them. */
export function packetReferenceIds(item: QueueItemLike): number[] {
  const ids: number[] = [];
  const add = (value: unknown) => {
    const id = positiveInt(value);
    if (id != null && !ids.includes(id)) ids.push(id);
  };
  const { referenceIds, citation } = item.payload;
  if (Array.isArray(referenceIds)) referenceIds.forEach(add);
  if (citation && typeof citation === 'object') add((citation as { id?: unknown }).id);
  return ids;
}

/**
 * The (drug, parameter) a parameter target is about, read from the payload
 * the queue already resolved, so the packet cannot name a different row than
 * the item does.
 */
export function packetParameterTarget(
  item: QueueItemLike,
): { drugId: number; parameter: string } | null {
  const p = item.payload;
  let drugId: number | null = null;
  let parameter: unknown = null;
  if (item.targetType === 'drug_parameter_revision') {
    drugId = positiveInt((p.drug as { id?: unknown } | undefined)?.id);
    parameter = p.parameter;
  } else if (item.targetType === 'pending_edit') {
    if (p.editType === 'param_entry') {
      // An update or delete names the entry, whose drug and parameter the
      // queue already resolved into `currentEntry`. A create names the drug
      // directly. An update whose entry is gone resolves to nothing, as the
      // queue's own baseline does.
      const entry = p.currentEntry as { drugId?: unknown; parameter?: unknown } | undefined;
      if (entry) {
        drugId = positiveInt(entry.drugId);
        parameter = entry.parameter;
      } else if (paramEntryOp(p.proposedValue) === 'create') {
        drugId = positiveInt(p.targetId);
        parameter = p.parameter;
      }
    } else if (p.editType === 'parameter') {
      drugId = positiveInt(p.targetId);
      parameter = p.parameter;
    }
  }
  if (drugId == null || typeof parameter !== 'string' || !parameter) return null;
  return { drugId, parameter };
}

export async function buildVerificationPacket(item: QueueItemLike): Promise<VerificationPacket> {
  const db = getDb();
  const referenceIds = packetReferenceIds(item);
  const target = packetParameterTarget(item);

  const [citationRows, reviewRows, pdfRows, requestRows, entries] = await Promise.all([
    referenceIds.length
      ? db
          .select({
            id: citations.id,
            type: citations.type,
            identifier: citations.identifier,
            metadata: citations.metadata,
            workKindStatus: citations.workKindStatus,
          })
          .from(citations)
          .where(inArray(citations.id, referenceIds))
      : Promise.resolve([]),
    referenceIds.length
      ? db
          .select({
            id: paperReviews.id,
            citationId: paperReviews.citationId,
            readInFull: paperReviews.readInFull,
            conclusionSupport: paperReviews.conclusionSupport,
            reviewConfidence: paperReviews.reviewConfidence,
            overallScore: paperReviews.overallScore,
            updatedAt: paperReviews.updatedAt,
          })
          .from(paperReviews)
          .where(inArray(paperReviews.citationId, referenceIds))
      : Promise.resolve([]),
    referenceIds.length
      ? db
          .selectDistinct({ citationId: citationPdfs.citationId })
          .from(citationPdfs)
          .where(inArray(citationPdfs.citationId, referenceIds))
      : Promise.resolve([]),
    referenceIds.length
      ? db
          .selectDistinct({ citationId: pdfRequests.citationId })
          .from(pdfRequests)
          .where(and(inArray(pdfRequests.citationId, referenceIds), eq(pdfRequests.status, 'open')))
      : Promise.resolve([]),
    target ? listEntriesForDrug(target.drugId, target.parameter) : Promise.resolve([]),
  ]);

  const citationById = new Map(citationRows.map((c) => [c.id, c]));
  const reviewByCitation = new Map(reviewRows.map((r) => [r.citationId, r]));
  const storedPdf = new Set(pdfRows.map((r) => r.citationId));
  const openRequest = new Set(requestRows.map((r) => r.citationId));

  const references: PacketReference[] = [];
  const missingReferenceIds: number[] = [];
  const referencesWithoutFullText: number[] = [];
  for (const id of referenceIds) {
    const citation = citationById.get(id);
    if (!citation) {
      missingReferenceIds.push(id);
      continue;
    }
    const review = reviewByCitation.get(id);
    const hasPdf = storedPdf.has(id);
    if (!hasPdf && !review?.readInFull) referencesWithoutFullText.push(id);
    references.push({
      citationId: id,
      type: citation.type,
      identifier: citation.identifier,
      metadata: citation.metadata,
      workKindStatus: citation.workKindStatus,
      review: review
        ? {
            id: review.id,
            readInFull: review.readInFull,
            conclusionSupport: review.conclusionSupport,
            reviewConfidence: review.reviewConfidence,
            overallScore: review.overallScore,
            updatedAt: review.updatedAt.toISOString(),
            path: `/api/paper-reviews?citationId=${id}`,
          }
        : null,
      fullText: {
        storedPdf: hasPdf,
        pdfPath: hasPdf ? `/api/citation-pdf?citationId=${id}` : null,
        openPdfRequest: openRequest.has(id),
      },
    });
  }

  return {
    references,
    missingReferenceIds,
    parameter: target
      ? {
          ...target,
          entryBacked: isDrugParameterId(target.parameter)
            ? parameterIsEntryBacked(target.parameter)
            : false,
          entries,
        }
      : null,
    referencesWithoutFullText,
  };
}
