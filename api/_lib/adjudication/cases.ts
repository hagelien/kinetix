/**
 * T3 adjudication cases: opening, invalidating and seating
 * (docs/plans/2026-09-18-t3-adjudication-backend.md §3.1–§3.3, §3.6).
 *
 * A case is a durable, version-pinned record. It opens through the detector
 * (./detector.ts) only, at verdict time and from the sweep, and is never
 * edited to a new version: a target that moves invalidates its live case and
 * re-enters detection as a different (target, version) key. The key is
 * permanent, so a version is adjudicated at most once however often the sweep
 * re-reads a standing trigger.
 *
 * Everything that reads the lower-tier verdicts does so under
 * `lockVerificationSourceRow`, the lock every verdict write takes first, so a
 * case's snapshots are one consistent cut of the appeal record.
 */

import { and, asc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm';
import { getDb, inTransaction, isInPoolTransaction } from '../db.js';
import {
  adjudicationCaseSeats,
  adjudicationCases,
  adjudicationDetectorChecks,
  adjudicationOpinions,
  adjudicationRequests,
  agentVerifications,
  agents,
  disputes,
  users,
  type AdjudicationDisputeSnapshot,
  type AdjudicationSeat,
  type AdjudicationTrigger,
  type AdjudicationVerdictSnapshot,
  type AgentVerificationEvidenceRef,
  type AgentVerificationTargetType,
} from '../../../db/schema.js';
import {
  lockVerificationSourceRow,
  verificationTargetVersion,
} from '../verification-targets.js';
import {
  ACTIVE_AGENT_ROLES,
  targetAuthorUserId,
  targetAuthorUserIds,
  targetKey,
} from '../agent-verifications.js';
import { FLAGSHIP_TIER } from '../../../src/lib/modelTiers.js';
import { classifyAdjudicationCase, disputeOriginOf } from './detector.js';
import { bindPanelTarget, canonicalJson, liveHydratedTarget } from './snapshot.js';
import { reviewTargetIsLive } from '../live-review-targets.js';

/**
 * The open disputes about one version of a target. A person's dispute
 * survives an in-place revision bound to the version it was raised against; it
 * says nothing about the revised payload a case on the new version
 * adjudicates. A legacy dispute with no recorded version cannot be placed, so
 * it is kept: the safe reading where a person's authority is at stake.
 *
 * Read under the target's source-row lock by every T3 writer that acts on
 * them — the detector, a seat claim and the seal — so a dispute filed a
 * moment earlier is never missed.
 */
export async function openDisputesOnVersion(args: {
  targetType: string;
  targetId: number;
  targetVersion: string;
}) {
  return getDb()
    .select({
      id: disputes.id,
      source: disputes.source,
      createdBy: disputes.createdBy,
      reasonMd: disputes.reasonMd,
      evidenceRefs: disputes.evidenceRefs,
      createdAt: disputes.createdAt,
    })
    .from(disputes)
    .where(
      and(
        eq(disputes.targetType, args.targetType),
        eq(disputes.targetId, args.targetId),
        eq(disputes.status, 'open'),
        or(eq(disputes.targetVersion, args.targetVersion), isNull(disputes.targetVersion)),
      ),
    )
    .orderBy(asc(disputes.id));
}

/**
 * A case's copied open disputes with those open on its version now, by id:
 * merged, never narrowed.
 */
export function mergeOpenDisputes(
  known: AdjudicationDisputeSnapshot[],
  openNow: Awaited<ReturnType<typeof openDisputesOnVersion>>,
): AdjudicationDisputeSnapshot[] {
  const ids = new Set(known.map((d) => d.disputeId));
  return [
    ...known,
    ...openNow
      .filter((d) => !ids.has(d.id))
      .map((d) => ({
        disputeId: d.id,
        source: d.source,
        createdBy: d.createdBy,
        reasonMd: d.reasonMd,
        evidenceRefs: d.evidenceRefs as AdjudicationDisputeSnapshot['evidenceRefs'],
        createdAt: d.createdAt.toISOString(),
      })),
  ];
}

/** States a case can still act in; the rest are terminal. */
export const LIVE_CASE_STATES = ['open', 'sealed'] as const;

/**
 * Why a case was closed without a decision. `target_version_moved`: the
 * payload changed under it. `disagreement_withdrawn`: before the panel
 * finished, the disagreement it rested on went away on the same version (a
 * dispute withdrawn in the control phase, a verdict changed) — the case
 * opened on a disagreement that did not survive, so the panel must not get it.
 */
export type InvalidatedReason =
  | 'target_version_moved'
  | 'disagreement_withdrawn'
  // The version is unchanged but the target can no longer be served to a
  // panelist (a wiki page unpublished under it, say): nobody may adjudicate
  // a proposition they cannot read.
  | 'target_unavailable'
  // The version is unchanged but what the target is compared against (a
  // current value, entry or content served beside it) moved under the panel,
  // so its seats may have read different packets (./snapshot.ts).
  | 'target_drifted'
  // A bound panel must not decide on a different competing-scope premise.
  | 'competing_scope_changed';

export type DetectOutcome = {
  /** Live cases on this target closed because the target moved under them. */
  invalidated: number;
  /** The current version's case, if any. */
  caseId: number | null;
  result:
    | 'opened'
    | 'reopened'
    | 'joined'
    | 'unchanged'
    | 'retired'
    | 'terminal'
    | 'none';
};

/** Merge disputes by id, keeping the case's own copies and adding new ones. */
function mergeDisputes(
  kept: readonly AdjudicationDisputeSnapshot[],
  seen: readonly AdjudicationDisputeSnapshot[],
): AdjudicationDisputeSnapshot[] {
  const ids = new Set(kept.map((d) => d.disputeId));
  return [...kept, ...seen.filter((d) => !ids.has(d.disputeId))];
}

/** A reversible scope premise includes who raised it and what they said. */
function competingScopePremise(record: {
  triggers: readonly AdjudicationTrigger[] | null;
  triggerDetail: Record<string, unknown> | null;
  t2Snapshot: readonly AdjudicationVerdictSnapshot[];
}): string {
  const detail = record.triggerDetail?.competing_scope as { verificationIds?: unknown } | undefined;
  const ids = Array.isArray(detail?.verificationIds)
    ? detail.verificationIds.filter((id): id is number => typeof id === 'number').sort((a, b) => a - b)
    : [];
  return canonicalJson({
    active: (record.triggers ?? []).includes('competing_scope'),
    ids,
    verdicts: record.t2Snapshot.filter((v) => ids.includes(v.verificationId))
      .map(({ recordedAt: _recordedAt, ...premise }) => premise)
      .sort((a, b) => a.verificationId - b.verificationId),
  });
}

/**
 * Re-evaluate one target: invalidate any live case pinned to a version the
 * target has moved past, then open, update or retire the case for its
 * current version as the detector now reads it.
 */
export async function detectAdjudicationCase(args: {
  targetType: AgentVerificationTargetType;
  targetId: number;
}): Promise<DetectOutcome> {
  return inTransaction(async () => {
    const tx = getDb();
    await lockVerificationSourceRow(tx, args.targetType, args.targetId);
    const version = await verificationTargetVersion(args, tx);
    const now = new Date();

    // A moved (or vanished) target ends every live case pinned elsewhere. The
    // case is never carried to the new version: the panel adjudicated that
    // payload, and a different one is a different case.
    const invalidatedRows = await tx
      .update(adjudicationCases)
      .set({
        state: 'invalidated',
        closedAt: now,
        invalidatedReason: 'target_version_moved' satisfies InvalidatedReason,
        lastCheckedAt: now,
      })
      .where(
        and(
          eq(adjudicationCases.targetType, args.targetType),
          eq(adjudicationCases.targetId, args.targetId),
          inArray(adjudicationCases.state, [...LIVE_CASE_STATES]),
          version === null
            ? sql`true`
            : ne(adjudicationCases.targetVersion, version),
        ),
      )
      .returning({ id: adjudicationCases.id });
    const invalidated = invalidatedRows.length;

    const activity = await tx.execute<{ at: string | Date | null }>(sql`
      select greatest(
        (select max(updated_at) from agent_verifications
          where target_type = ${args.targetType} and target_id = ${args.targetId}),
        (select max(updated_at) from disputes
          where target_type = ${args.targetType} and target_id = ${args.targetId}),
        (select max(created_at) from adjudication_requests
          where target_type = ${args.targetType} and target_id = ${args.targetId})
      ) as at
    `);
    const at = activity.rows[0]?.at ?? null;
    const activityAt = at === null ? null : new Date(at);
    const recordCheck = () =>
      tx
        .insert(adjudicationDetectorChecks)
        .values({ ...args, checkedAt: now, activityAt })
        .onConflictDoUpdate({
          target: [adjudicationDetectorChecks.targetType, adjudicationDetectorChecks.targetId],
          set: { checkedAt: now, activityAt },
        });

    if (version === null) {
      await recordCheck();
      return { invalidated, caseId: null, result: 'none' };
    }

    const verdicts = await tx
      .select({
        id: agentVerifications.id,
        agentId: agentVerifications.agentId,
        verdict: agentVerifications.verdict,
        rationaleMd: agentVerifications.rationaleMd,
        evidenceRefs: agentVerifications.evidenceRefs,
        verifierTier: agentVerifications.verifierTier,
        model: agentVerifications.model,
        isImplicit: agentVerifications.isImplicit,
        competingScope: agentVerifications.competingScope,
        recordedAt: agentVerifications.updatedAt,
      })
      .from(agentVerifications)
      .where(
        and(
          eq(agentVerifications.targetType, args.targetType),
          eq(agentVerifications.targetId, args.targetId),
        ),
      )
      .orderBy(asc(agentVerifications.id));
    const openDisputes = await openDisputesOnVersion({
      targetType: args.targetType,
      targetId: args.targetId,
      targetVersion: version,
    });
    // Decided disputes across every version: the correction loop is exactly
    // the cycles a proposition went through on its way to this version.
    const [decided] = await tx
      .select({ n: sql<number>`count(*)::int` })
      .from(disputes)
      .where(
        and(
          eq(disputes.targetType, args.targetType),
          eq(disputes.targetId, args.targetId),
          eq(disputes.status, 'resolved'),
          inArray(disputes.resolution, ['upheld', 'rejected']),
        ),
      );

    // A person's request for an adjudication speaks only to the version they
    // read, like their dispute: a revision leaves it behind.
    const humanRequests = await tx
      .select({
        id: adjudicationRequests.id,
        requestedBy: adjudicationRequests.requestedBy,
        createdAt: adjudicationRequests.createdAt,
      })
      .from(adjudicationRequests)
      .where(
        and(
          eq(adjudicationRequests.targetType, args.targetType),
          eq(adjudicationRequests.targetId, args.targetId),
          eq(adjudicationRequests.targetVersion, version),
        ),
      )
      .orderBy(asc(adjudicationRequests.id));

    const detected = classifyAdjudicationCase({
      verdicts: verdicts.map((v) => ({
        ...v,
        evidenceRefs: (v.evidenceRefs ?? []) as AgentVerificationEvidenceRef[],
      })),
      openDisputes,
      decidedDisputeCount: Number(decided?.n ?? 0),
      humanRequests,
    });

    const [existing] = await tx
      .select({
        id: adjudicationCases.id,
        state: adjudicationCases.state,
        invalidatedReason: adjudicationCases.invalidatedReason,
        triggers: adjudicationCases.triggers,
        triggerDetail: adjudicationCases.triggerDetail,
        t1Snapshot: adjudicationCases.t1Snapshot,
        t2Snapshot: adjudicationCases.t2Snapshot,
        adjudicatedTarget: adjudicationCases.adjudicatedTarget,
      })
      .from(adjudicationCases)
      .where(
        and(
          eq(adjudicationCases.targetType, args.targetType),
          eq(adjudicationCases.targetId, args.targetId),
          eq(adjudicationCases.targetVersion, version),
        ),
      )
      .for('update');

    let outcome: DetectOutcome;
    if (!detected) {
      // The disagreement is gone on this version. A case the panel has not
      // finished retires; a sealed one keeps its record.
      if (existing && existing.state === 'open') {
        await tx
          .update(adjudicationCases)
          .set({
            state: 'invalidated',
            closedAt: now,
            invalidatedReason: 'disagreement_withdrawn' satisfies InvalidatedReason,
            lastCheckedAt: now,
          })
          .where(eq(adjudicationCases.id, existing.id));
        outcome = { invalidated, caseId: existing.id, result: 'retired' };
      } else {
        outcome = { invalidated, caseId: existing?.id ?? null, result: 'none' };
      }
    } else if (!existing) {
      const [opened] = await tx
        .insert(adjudicationCases)
        .values({
          targetType: args.targetType,
          targetId: args.targetId,
          targetVersion: version,
          triggers: detected.triggers,
          triggerDetail: detected.triggerDetail,
          disputeOrigin: detected.disputeOrigin,
          t2VerificationId: detected.t2VerificationId,
          t2Snapshot: detected.t2Snapshot,
          t1Snapshot: detected.t1Snapshot,
          lastCheckedAt: now,
        })
        .onConflictDoNothing({
          target: [
            adjudicationCases.targetType,
            adjudicationCases.targetId,
            adjudicationCases.targetVersion,
          ],
        })
        .returning({ id: adjudicationCases.id });
      outcome = opened
        ? { invalidated, caseId: opened.id, result: 'opened' }
        : { invalidated, caseId: null, result: 'none' };
    } else if ((LIVE_CASE_STATES as readonly string[]).includes(existing.state)) {
      const scopeChanged = competingScopePremise(existing) !== competingScopePremise(detected);
      if (scopeChanged && existing.adjudicatedTarget) {
        // Preserve the packet and opinions as evidence of what these seats read.
        // As with target drift, a changed premise cannot inherit their decision.
        await tx.update(adjudicationCases).set({
          state: 'invalidated',
          closedAt: now,
          invalidatedReason: 'competing_scope_changed' satisfies InvalidatedReason,
          lastCheckedAt: now,
        }).where(eq(adjudicationCases.id, existing.id));
        await recordCheck();
        return { invalidated: invalidated + 1, caseId: existing.id, result: 'retired' };
      }
      // A live case takes on what has appeared since: a new trigger code, and
      // any dispute raised on this version since it opened. The origin is
      // recomputed over every dispute the case has seen, so a person's later
      // dispute makes the case theirs to close — it never narrows back to
      // `agent`. A scope change refreshes T2 only before any seat binds the packet.
      const known = new Set<AdjudicationTrigger>(existing.triggers ?? []);
      const added = detected.triggers.filter((t) => !known.has(t));
      const currentTriggers = [...(existing.triggers ?? []), ...added].filter(
        (t) => t !== 'competing_scope' || detected.triggers.includes(t),
      );
      const openDisputesSeen = mergeDisputes(
        existing.t1Snapshot.openDisputes,
        detected.t1Snapshot.openDisputes,
      );
      const newDisputes =
        openDisputesSeen.length > existing.t1Snapshot.openDisputes.length;
      const triggerDetail = { ...(existing.triggerDetail ?? {}) };
      if (!detected.triggers.includes('competing_scope')) delete triggerDetail.competing_scope;
      else triggerDetail.competing_scope = detected.triggerDetail.competing_scope;
      for (const t of added) {
        if (t in detected.triggerDetail) triggerDetail[t] = detected.triggerDetail[t];
      }
      // A person's request is theirs, not only a trigger code: one made after
      // the case already carried `human_request` is recorded on it too, so
      // every requester can find their request on the case it joined.
      const newRequests =
        known.has('human_request') &&
        requestIdsOf(detected.triggerDetail).some(
          (id) => !requestIdsOf(existing.triggerDetail).includes(id),
        );
      if (newRequests) triggerDetail.human_request = detected.triggerDetail.human_request;
      await tx
        .update(adjudicationCases)
        .set({
          lastCheckedAt: now,
          ...(added.length > 0 || newRequests || scopeChanged
            ? { triggers: currentTriggers, triggerDetail }
            : {}),
          ...(scopeChanged ? {
            t2VerificationId: detected.t2VerificationId,
            t2Snapshot: detected.t2Snapshot,
          } : {}),
          ...(newDisputes
            ? {
                t1Snapshot: { ...existing.t1Snapshot, openDisputes: openDisputesSeen },
                disputeOrigin: disputeOriginOf(openDisputesSeen),
              }
            : {}),
        })
        .where(eq(adjudicationCases.id, existing.id));
      outcome = {
        invalidated,
        caseId: existing.id,
        result: added.length > 0 || newDisputes || newRequests || scopeChanged ? 'joined' : 'unchanged',
      };
    } else if (
      existing.state === 'invalidated' &&
      existing.invalidatedReason === ('disagreement_withdrawn' satisfies InvalidatedReason) &&
      !(await caseHasOpinions(existing.id))
    ) {
      // The disagreement came back on the same version before anyone
      // adjudicated it. Nothing was decided, so this is the same case again,
      // on a fresh cut of the record; its seats are released because the
      // conflict set may have changed.
      await tx.delete(adjudicationCaseSeats).where(eq(adjudicationCaseSeats.caseId, existing.id));
      await tx
        .update(adjudicationCases)
        .set({
          state: 'open',
          closedAt: null,
          invalidatedReason: null,
          triggers: detected.triggers,
          triggerDetail: detected.triggerDetail,
          disputeOrigin: detected.disputeOrigin,
          t2VerificationId: detected.t2VerificationId,
          t2Snapshot: detected.t2Snapshot,
          t1Snapshot: detected.t1Snapshot,
          lastCheckedAt: now,
        })
        .where(eq(adjudicationCases.id, existing.id));
      outcome = { invalidated, caseId: existing.id, result: 'reopened' };
    } else {
      // That version has been adjudicated (or abandoned mid-panel): never again.
      outcome = { invalidated, caseId: existing.id, result: 'terminal' };
    }
    await recordCheck();
    return outcome;
  });
}

/** The `adjudication_requests` ids a case's trigger detail records. */
function requestIdsOf(triggerDetail: Record<string, unknown> | null | undefined): number[] {
  const detail = triggerDetail?.human_request as { requestIds?: unknown } | undefined;
  return Array.isArray(detail?.requestIds) ? (detail.requestIds as number[]) : [];
}

/**
 * Re-evaluate the target inside the caller's transaction — the one that just
 * changed a trigger input (a verdict, a withdrawal) under the target's
 * source-row lock — so the case and its inputs commit together and no T3
 * writer can act on the case between the two. Run under a savepoint: a
 * detector fault is rolled back alone and logged (the sweep and the seal's
 * own re-check are the backstop), never taking the caller's write with it.
 * Returns null on a fault.
 */
export async function detectAdjudicationCaseWithin(args: {
  targetType: AgentVerificationTargetType;
  targetId: number;
}): Promise<DetectOutcome | null> {
  const atomic = isInPoolTransaction();
  const db = getDb();
  if (atomic) await db.execute(sql`SAVEPOINT adjudication_detect`);
  try {
    const outcome = await detectAdjudicationCase(args);
    if (atomic) await db.execute(sql`RELEASE SAVEPOINT adjudication_detect`);
    return outcome;
  } catch (err) {
    if (atomic) {
      await db.execute(sql`ROLLBACK TO SAVEPOINT adjudication_detect`).catch(() => undefined);
    }
    console.error(
      `[adjudication] detection failed for ${args.targetType}:${args.targetId}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}

/**
 * Bring a case up to date with its target before a T3 writer acts on it (a
 * seat claim, an opinion, the seal), under the source-row lock the caller
 * already holds. A trigger input can change in any writer — a re-verdict, a
 * withdrawal, a tier restamp — so the case is re-read through the detector
 * here rather than trusted: a disagreement that no longer stands retires the
 * case instead of letting the panel seal it. Returns the case's state now.
 */
export async function refreshCaseUnderLock(kase: {
  id: number;
  targetType: string;
  targetId: number;
}): Promise<string | null> {
  await detectAdjudicationCase({
    targetType: kase.targetType as AgentVerificationTargetType,
    targetId: kase.targetId,
  });
  const [now] = await getDb()
    .select({ state: adjudicationCases.state })
    .from(adjudicationCases)
    .where(eq(adjudicationCases.id, kase.id));
  return now?.state ?? null;
}

async function caseHasOpinions(caseId: number): Promise<boolean> {
  const [row] = await getDb()
    .select({ id: adjudicationOpinions.id })
    .from(adjudicationOpinions)
    .where(eq(adjudicationOpinions.caseId, caseId))
    .limit(1);
  return row !== undefined;
}

export type AdjudicationRequestResult =
  | { ok: true; requestId: number; inserted: boolean; detection: DetectOutcome }
  | { ok: false; reason: 'target_not_found' | 'target_version_stale' | 'target_unavailable' }
  | { ok: false; reason: 'case_closed'; caseId: number };

/** Thrown inside the request transaction so a request that cannot be served is not kept. */
class AdjudicationRequestRefused extends Error {
  constructor(readonly caseId: number) {
    super('the case for this version is closed');
    this.name = 'AdjudicationRequestRefused';
  }
}

/**
 * Record a person's request for an agent adjudication of one version of a
 * target (T3 trigger 5, agents/drug-db-adjudication.md §2), then run the
 * detector on it.
 *
 * The version is re-read under the target's source-row lock — the lock every
 * T3 reader takes — so a request is never bound to a payload the person did
 * not read. One request per person per version: asking again returns the
 * first. A request made before blind T2 has spoken is kept and opens the case
 * when the flagship verdict lands.
 *
 * The detector runs inside the same transaction, under the same lock, so the
 * request is on the live case before any other T3 writer can act on it. Run
 * after the commit, the second seat's final opinion could take the lock in
 * between and seal — and close an agent-only case automatically — on the
 * triggers it had before, while the person was told their request stood. A
 * detector fault therefore fails the request as a whole, and the person asks
 * again.
 *
 * A target a panel could not be served (a decided proposal, an unpublished
 * page) is refused as `target_unavailable` before anything is written.
 *
 * A request is kept only where it will reach a person: on the version's case
 * (opened, joined or reopened by it, or already carrying it), or with no case
 * yet because blind T2 has not spoken — the case then opens with it. A
 * version whose case is closed without it (decided, or invalidated beyond
 * reopening) is adjudicated at most once (plan §3.2), so the request is
 * refused as `case_closed` and nothing is written.
 */
export async function requestAdjudication(args: {
  targetType: AgentVerificationTargetType;
  targetId: number;
  targetVersion: string;
  requestedBy: number;
  reasonMd: string;
}): Promise<AdjudicationRequestResult> {
  async function record(
    tx: ReturnType<typeof getDb>,
  ): Promise<
    | { ok: true; requestId: number; inserted: boolean }
    | { ok: false; reason: 'target_not_found' | 'target_version_stale' | 'target_unavailable' }
  > {
    const version = await verificationTargetVersion(args, tx);
    if (version === null) return { ok: false as const, reason: 'target_not_found' as const };
    if (version !== args.targetVersion) {
      return { ok: false as const, reason: 'target_version_stale' as const };
    }
    // A panel can only adjudicate what it can be served: a decided proposal
    // (approved, rejected, returned, withdrawn) or an unpublished wiki page
    // would close the case at the first seat claim (./snapshot.ts). Read as
    // a panelist with no part in the case would read it.
    const served = await liveHydratedTarget(args, { agentId: 0, agentUserId: 0 });
    if (!served || served.targetVersion !== version) {
      return { ok: false as const, reason: 'target_unavailable' as const };
    }
    const [inserted] = await tx
      .insert(adjudicationRequests)
      .values({
        targetType: args.targetType,
        targetId: args.targetId,
        targetVersion: args.targetVersion,
        requestedBy: args.requestedBy,
        reasonMd: args.reasonMd,
      })
      .onConflictDoNothing({
        target: [
          adjudicationRequests.targetType,
          adjudicationRequests.targetId,
          adjudicationRequests.targetVersion,
          adjudicationRequests.requestedBy,
        ],
      })
      .returning({ id: adjudicationRequests.id });
    if (inserted) return { ok: true as const, requestId: inserted.id, inserted: true };
    const [existing] = await tx
      .select({ id: adjudicationRequests.id })
      .from(adjudicationRequests)
      .where(
        and(
          eq(adjudicationRequests.targetType, args.targetType),
          eq(adjudicationRequests.targetId, args.targetId),
          eq(adjudicationRequests.targetVersion, args.targetVersion),
          eq(adjudicationRequests.requestedBy, args.requestedBy),
        ),
      );
    return { ok: true as const, requestId: existing!.id, inserted: false };
  }
  try {
    return await inTransaction(async () => {
      const tx = getDb();
      await lockVerificationSourceRow(tx, args.targetType, args.targetId);
      const written = await record(tx);
      if (!written.ok) return written;
      // Joins this transaction (`inTransaction` nests), so the source-row lock
      // is held from the version check through the case update.
      const detection = await detectAdjudicationCase({
        targetType: args.targetType,
        targetId: args.targetId,
      });
      const [kase] = await tx
        .select({
          id: adjudicationCases.id,
          state: adjudicationCases.state,
          invalidatedReason: adjudicationCases.invalidatedReason,
          triggerDetail: adjudicationCases.triggerDetail,
        })
        .from(adjudicationCases)
        .where(
          and(
            eq(adjudicationCases.targetType, args.targetType),
            eq(adjudicationCases.targetId, args.targetId),
            eq(adjudicationCases.targetVersion, args.targetVersion),
          ),
        );
      const attached = !kase || requestIdsOf(kase.triggerDetail).includes(written.requestId);
      // A case retired before any opinion reopens, request included, once the
      // disagreement or the T2 verdict it lost returns on this version.
      const reopenable =
        kase?.state === 'invalidated' &&
        kase.invalidatedReason === ('disagreement_withdrawn' satisfies InvalidatedReason) &&
        !(await caseHasOpinions(kase.id));
      if (!attached && !reopenable) throw new AdjudicationRequestRefused(kase!.id);
      return { ...written, detection };
    });
  } catch (err) {
    if (err instanceof AdjudicationRequestRefused) {
      return { ok: false, reason: 'case_closed', caseId: err.caseId };
    }
    throw err;
  }
}

export interface AdjudicationSweepResult {
  checked: number;
  opened: number[];
  joined: number[];
  retired: number[];
  invalidated: number;
}

/**
 * The backstop for the verdict-time detector. Two windows, each of which
 * drains rather than re-reading one prefix:
 *
 * - live cases, least recently checked first — so a target that moved is
 *   eventually reached even when nobody verdicts it again;
 * - targets where blind T2 has spoken and a disagreement is on record — a
 *   dispute verdict, an open dispute, a flagship verdict finding competing
 *   scope, or a person's request for an adjudication — whose
 *   verdict/dispute/request activity is newer than the detector last saw (or
 *   that it never checked), oldest first.
 *
 * Idempotent: the permanent case key makes a re-read a no-op.
 */
export async function sweepAdjudicationCases(
  limit = 50,
): Promise<AdjudicationSweepResult> {
  const db = getDb();
  const live = await db
    .select({
      targetType: adjudicationCases.targetType,
      targetId: adjudicationCases.targetId,
    })
    .from(adjudicationCases)
    .where(inArray(adjudicationCases.state, [...LIVE_CASE_STATES]))
    .orderBy(sql`${adjudicationCases.lastCheckedAt} asc nulls first`, asc(adjudicationCases.id))
    .limit(limit);

  const candidates = (
    await db.execute<{ target_type: string; target_id: number }>(sql`
      with activity as (
        select av.target_type, av.target_id,
          greatest(
            max(av.updated_at),
            (select max(d.updated_at) from disputes d
              where d.target_type = av.target_type and d.target_id = av.target_id),
            (select max(r.created_at) from adjudication_requests r
              where r.target_type = av.target_type and r.target_id = av.target_id)
          ) as activity_at
        from agent_verifications av
        where exists (
            select 1 from agent_verifications f
            where f.target_type = av.target_type and f.target_id = av.target_id
              and f.is_implicit = false and f.verifier_tier = ${FLAGSHIP_TIER}
          )
          and (
            exists (
              select 1 from agent_verifications dv
              where dv.target_type = av.target_type and dv.target_id = av.target_id
                and dv.is_implicit = false and dv.verdict = 'dispute'
            )
            or exists (
              select 1 from disputes od
              where od.target_type = av.target_type and od.target_id = av.target_id
                and od.status = 'open'
            )
            or exists (
              select 1 from agent_verifications cv
              where cv.target_type = av.target_type and cv.target_id = av.target_id
                and cv.is_implicit = false and cv.verifier_tier = ${FLAGSHIP_TIER}
                and cv.competing_scope = true
            )
            or exists (
              select 1 from adjudication_requests rq
              where rq.target_type = av.target_type and rq.target_id = av.target_id
            )
          )
        group by av.target_type, av.target_id
      )
      select a.target_type, a.target_id
      from activity a
      left join adjudication_detector_checks c
        on c.target_type = a.target_type and c.target_id = a.target_id
      where (c.target_id is null
        or c.activity_at is null
        or a.activity_at > c.activity_at)
        -- No new case on a revision a newer one replaced, or on retired
        -- drug-page text (live-review-targets.ts). Live cases are still
        -- swept through the first window above.
        and ${reviewTargetIsLive(sql`a.target_type`, sql`a.target_id`)}
      order by a.activity_at asc
      limit ${limit}
    `)
  ).rows.map((r) => ({ targetType: r.target_type, targetId: Number(r.target_id) }));

  const seen = new Set<string>();
  const result: AdjudicationSweepResult = {
    checked: 0,
    opened: [],
    joined: [],
    retired: [],
    invalidated: 0,
  };
  for (const t of [...live, ...candidates]) {
    const key = `${t.targetType}:${t.targetId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    try {
      const outcome = await detectAdjudicationCase({
        targetType: t.targetType as AgentVerificationTargetType,
        targetId: t.targetId,
      });
      result.checked += 1;
      result.invalidated += outcome.invalidated;
      if (outcome.caseId === null) continue;
      if (outcome.result === 'opened' || outcome.result === 'reopened') {
        result.opened.push(outcome.caseId);
      } else if (outcome.result === 'joined') {
        result.joined.push(outcome.caseId);
      } else if (outcome.result === 'retired') {
        result.retired.push(outcome.caseId);
      }
    } catch (err) {
      // One bad target must not stop the sweep.
      console.error(
        `[adjudication] detection failed for ${key}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }
  return result;
}

export type ClaimSeatResult =
  | { ok: true; seat: AdjudicationSeat; alreadySeated: boolean }
  | {
      ok: false;
      reason:
        | 'case_not_found'
        | 'case_not_open'
        | 'not_eligible'
        | 'conflicted'
        | 'target_unavailable'
        | 'target_drifted'
        | 'target_version_moved'
        | 'panel_full';
    };

/** What the conflict rule reads off a case. */
type ConflictCase = {
  targetType: string;
  targetId: number;
  t1Snapshot: { verdicts: { agentId: number }[]; openDisputes: { createdBy: number }[] };
  t2Snapshot: { agentId: number }[];
};

/**
 * The users whose agents conflict with a case: every identity behind a dispute
 * it rests on, and the target's author.
 *
 * The author is the wide one (`targetAuthorUserId`), not the notice-scoped
 * `contributionAuthorUserId`, which drops an edit whose client-writable
 * `proposed_meta.source` claims conversation ingestion: the author's agent
 * must never sit on its appeal.
 */
function conflictUserIds(kase: ConflictCase, authorUserId: number | null): Set<number> {
  const userIds = new Set<number>(kase.t1Snapshot.openDisputes.map((d) => d.createdBy));
  if (authorUserId !== null) userIds.add(authorUserId);
  return userIds;
}

/**
 * The conflict rule itself, over what was read for one case: everyone whose
 * verdict the case copied, every agent with a verdict on the target now, and
 * the agents of the users from {@link conflictUserIds}. Shared by the
 * single-case and batched reads so the two cannot drift.
 */
function conflictedAgentIdsOf(
  kase: ConflictCase,
  read: { liveVerdictAgentIds: Iterable<number>; conflictUserAgentIds: Iterable<number> },
): Set<number> {
  const conflicted = new Set<number>([
    ...kase.t2Snapshot.map((v) => v.agentId),
    ...kase.t1Snapshot.verdicts.map((v) => v.agentId),
  ]);
  // Every agent with a verdict on the target now, not only those the case
  // copied: the snapshots stay frozen while the disagreement holds, so an
  // agent that judged the target since would otherwise sit on its appeal.
  for (const id of read.liveVerdictAgentIds) conflicted.add(id);
  for (const id of read.conflictUserAgentIds) conflicted.add(id);
  return conflicted;
}

/**
 * Agents who cannot sit on this case's panel: everyone whose verdict it rests
 * on, every agent identity behind a dispute it rests on (a dispute can be
 * opened without a verdict), and the agent that authored the target — the
 * panel reviews their work, so it cannot include them.
 */
export async function conflictedAgentIds(kase: ConflictCase): Promise<Set<number>> {
  const live = await getDb()
    .select({ agentId: agentVerifications.agentId })
    .from(agentVerifications)
    .where(
      and(
        eq(agentVerifications.targetType, kase.targetType),
        eq(agentVerifications.targetId, kase.targetId),
      ),
    );
  const author = await targetAuthorUserId({
    targetType: kase.targetType as AgentVerificationTargetType,
    targetId: kase.targetId,
  });
  const userIds = conflictUserIds(kase, author);
  const rows =
    userIds.size > 0
      ? await getDb()
          .select({ id: agents.id })
          .from(agents)
          .where(inArray(agents.userId, [...userIds]))
      : [];
  return conflictedAgentIdsOf(kase, {
    liveVerdictAgentIds: live.map((v) => v.agentId),
    conflictUserAgentIds: rows.map((r) => r.id),
  });
}

/**
 * {@link conflictedAgentIds} for many cases, in the same order: three rounds
 * of reads for the whole list instead of three queries per case. The live
 * verdicts on every target in one query (`agent_verifs_target_idx`), the
 * targets' authors in one query per target type, read alongside it, and then
 * the agents of every conflicting user in one query.
 *
 * Not for a seat claim, an opinion or a seal: those read the conflicts under
 * the source-row lock, one case at a time (`liveConflictedAgentIds`). This is
 * for listing, where a stale answer is caught by the claim's own re-check.
 */
export async function conflictedAgentIdsForCases(
  kases: readonly ConflictCase[],
): Promise<Set<number>[]> {
  if (kases.length === 0) return [];
  const idsByType = new Map<string, Set<number>>();
  for (const k of kases) {
    let ids = idsByType.get(k.targetType);
    if (!ids) idsByType.set(k.targetType, (ids = new Set()));
    ids.add(k.targetId);
  }
  const db = getDb();
  const [live, authors] = await Promise.all([
    db
      .select({
        targetType: agentVerifications.targetType,
        targetId: agentVerifications.targetId,
        agentId: agentVerifications.agentId,
      })
      .from(agentVerifications)
      .where(
        or(
          ...[...idsByType].map(([targetType, ids]) =>
            and(
              eq(agentVerifications.targetType, targetType),
              inArray(agentVerifications.targetId, [...ids]),
            ),
          ),
        ),
      ),
    targetAuthorUserIds(kases),
  ]);
  const liveByTarget = new Map<string, number[]>();
  for (const v of live) {
    const key = targetKey(v);
    const ids = liveByTarget.get(key);
    if (ids) ids.push(v.agentId);
    else liveByTarget.set(key, [v.agentId]);
  }

  const userIdsByCase = kases.map((k) => conflictUserIds(k, authors.get(targetKey(k)) ?? null));
  const allUserIds = new Set(userIdsByCase.flatMap((ids) => [...ids]));
  const agentIdsByUser = new Map<number, number[]>();
  if (allUserIds.size > 0) {
    const rows = await db
      .select({ id: agents.id, userId: agents.userId })
      .from(agents)
      .where(inArray(agents.userId, [...allUserIds]));
    for (const r of rows) {
      const ids = agentIdsByUser.get(r.userId);
      if (ids) ids.push(r.id);
      else agentIdsByUser.set(r.userId, [r.id]);
    }
  }

  return kases.map((k, i) =>
    conflictedAgentIdsOf(k, {
      liveVerdictAgentIds: liveByTarget.get(targetKey(k)) ?? [],
      conflictUserAgentIds: [...userIdsByCase[i]!].flatMap((u) => agentIdsByUser.get(u) ?? []),
    }),
  );
}

/**
 * The agents with a part in the case now: `conflictedAgentIds` over the
 * case's disputes merged with those open on its version now. Read under the
 * source-row lock by every T3 write that seats or hears a panelist — the
 * claim, each opinion and the seal — so a part taken after the claim (a
 * verdict, a dispute) is caught before it counts.
 */
export async function liveConflictedAgentIds(kase: {
  targetType: string;
  targetId: number;
  targetVersion: string;
  t1Snapshot: { verdicts: { agentId: number }[]; openDisputes: AdjudicationDisputeSnapshot[] };
  t2Snapshot: { agentId: number }[];
}): Promise<Set<number>> {
  const openNow = await openDisputesOnVersion(kase);
  return conflictedAgentIds({
    ...kase,
    t1Snapshot: {
      ...kase.t1Snapshot,
      openDisputes: mergeOpenDisputes(kase.t1Snapshot.openDisputes, openNow),
    },
  });
}

/**
 * Take a free seat on an open case, before any case content is served (§3.2).
 *
 * Eligible: an active agent whose backing user holds an active role, with the
 * server-owned `adjudicator` grant AND the flagship tier — being flagship
 * alone grants nothing — and no part in the case (`conflictedAgentIds`).
 *
 * The claim takes the tier's lock order — the target's source row, then the
 * case row — so two adjudicators racing take turns, and a dispute filed on the
 * target serializes with it: the conflict check re-reads the version's open
 * disputes under that lock, not only the case's snapshot, so an agent that
 * disputed the target after the detector last refreshed the case cannot sit
 * on its own appeal. The unique indexes on (case, seat) and (case, agent) are
 * the backstop. The agent row is held FOR SHARE so an admin revoking the grant
 * serializes with it. Re-claiming returns the caller's existing seat. The
 * claim also binds the panel to one hydrated target (./snapshot.ts): the first
 * copies it onto the case, and a target that cannot be served or has drifted
 * since closes the case instead of seating anyone.
 */
export async function claimAdjudicationSeat(args: {
  caseId: number;
  agentId: number;
}): Promise<ClaimSeatResult> {
  const [peek] = await getDb()
    .select({ targetType: adjudicationCases.targetType, targetId: adjudicationCases.targetId })
    .from(adjudicationCases)
    .where(eq(adjudicationCases.id, args.caseId));
  if (!peek) return { ok: false, reason: 'case_not_found' };

  return inTransaction(async () => {
    const tx = getDb();
    await lockVerificationSourceRow(tx, peek.targetType, peek.targetId);
    const [kase] = await tx
      .select({
        id: adjudicationCases.id,
        targetType: adjudicationCases.targetType,
        targetId: adjudicationCases.targetId,
        targetVersion: adjudicationCases.targetVersion,
        state: adjudicationCases.state,
        t1Snapshot: adjudicationCases.t1Snapshot,
        t2Snapshot: adjudicationCases.t2Snapshot,
        triggers: adjudicationCases.triggers,
        triggerDetail: adjudicationCases.triggerDetail,
        adjudicatedTarget: adjudicationCases.adjudicatedTarget,
      })
      .from(adjudicationCases)
      .where(eq(adjudicationCases.id, args.caseId))
      .for('update');
    if (!kase) return { ok: false, reason: 'case_not_found' };

    const [agent] = await tx
      .select({ id: agents.id, userId: agents.userId })
      .from(agents)
      .innerJoin(users, eq(users.id, agents.userId))
      .where(
        and(
          eq(agents.id, args.agentId),
          eq(agents.status, 'active'),
          eq(agents.adjudicator, true),
          eq(agents.modelTier, FLAGSHIP_TIER),
          inArray(users.role, ACTIVE_AGENT_ROLES),
        ),
      )
      .for('share', { of: agents });
    if (!agent) return { ok: false, reason: 'not_eligible' };

    const [mine] = await tx
      .select({ seat: adjudicationCaseSeats.seat })
      .from(adjudicationCaseSeats)
      .where(
        and(
          eq(adjudicationCaseSeats.caseId, args.caseId),
          eq(adjudicationCaseSeats.agentId, args.agentId),
        ),
      );
    if (mine) return { ok: true, seat: mine.seat, alreadySeated: true };
    if (kase.state !== 'open') return { ok: false, reason: 'case_not_open' };
    // The disagreement the case rests on may have gone since it was last
    // refreshed (a re-verdict, a withdrawal): nobody takes a seat on it then.
    if ((await refreshCaseUnderLock(kase)) !== 'open') return { ok: false, reason: 'case_not_open' };

    // Detection can refresh an unbound case's triggers and T2 record. Bind the
    // first seat to that refreshed packet, not the pre-detection local object.
    const [refreshed] = await tx.select().from(adjudicationCases)
      .where(eq(adjudicationCases.id, kase.id));
    if (refreshed) Object.assign(kase, refreshed);

    if ((await liveConflictedAgentIds(kase)).has(args.agentId)) {
      return { ok: false, reason: 'conflicted' };
    }

    const taken = await tx
      .select({ seat: adjudicationCaseSeats.seat })
      .from(adjudicationCaseSeats)
      .where(eq(adjudicationCaseSeats.caseId, args.caseId));
    const takenSeats = new Set(taken.map((s) => s.seat));
    const free = (['a', 'b'] as const).find((s) => !takenSeats.has(s));
    if (!free) return { ok: false, reason: 'panel_full' };

    // Bind the panel to one hydrated target before any content is served:
    // the first claim copies it onto the case, a later one checks it still
    // holds (./snapshot.ts).
    const bound = await bindPanelTarget(kase, { agentId: agent.id, agentUserId: agent.userId });
    if (!bound.ok) return { ok: false, reason: bound.reason };

    const [inserted] = await tx
      .insert(adjudicationCaseSeats)
      .values({ caseId: args.caseId, seat: free, agentId: args.agentId })
      .onConflictDoNothing()
      .returning({ seat: adjudicationCaseSeats.seat });
    if (!inserted) return { ok: false, reason: 'panel_full' };
    return { ok: true, seat: inserted.seat, alreadySeated: false };
  });
}

/**
 * The calling agent, when it may act as an adjudicator now: active, its
 * backing user in an active role, the `adjudicator` grant AND the flagship
 * tier. `null` for a user who backs no agent at all (a person), and
 * `not_eligible` for an agent that lacks any of it.
 */
export async function resolveAdjudicator(
  userId: number,
): Promise<{ agentId: number; userId: number } | 'not_eligible' | null> {
  const [row] = await getDb()
    .select({
      agentId: agents.id,
      status: agents.status,
      adjudicator: agents.adjudicator,
      modelTier: agents.modelTier,
      role: users.role,
    })
    .from(agents)
    .innerJoin(users, eq(users.id, agents.userId))
    .where(eq(agents.userId, userId));
  if (!row) return null;
  const eligible =
    row.status === 'active' &&
    row.adjudicator &&
    row.modelTier === FLAGSHIP_TIER &&
    ACTIVE_AGENT_ROLES.includes(row.role);
  return eligible ? { agentId: row.agentId, userId } : 'not_eligible';
}
