/**
 * `GET /api/agent-verifications-queue?targetType=&targetId=&packet=1` — the
 * single-target lookup together with its verification packet
 * (api/_lib/verification-packet.ts): each cited reference with its paper
 * review fields and full-text state, and the drug parameter's existing
 * entries, so a per-target reviewer does not fetch them one call at a time.
 */
import type { IncomingMessage, ServerResponse } from 'node:http';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

const { getUserFromRequestMock } = vi.hoisted(() => ({
  getUserFromRequestMock: vi.fn(),
}));
vi.mock('../../api/_lib/auth.js', () => ({
  getUserFromRequest: getUserFromRequestMock,
}));

import {
  agents,
  citationPdfs,
  citations,
  drugParameterRevisions,
  paperReviews,
  parameterEntries,
  pdfRequests,
  pendingEdits,
} from '../../db/schema.js';
import handler from '../../api/agent-verifications-queue.js';
import {
  resetIntegrationDb,
  setupIntegrationDb,
  teardownIntegrationDb,
  type IntegrationDb,
} from './setup/harness.js';
import { seedDrug, seedUser } from './setup/seed.js';

let db: IntegrationDb;

beforeAll(async () => {
  db = await setupIntegrationDb();
});
afterAll(async () => {
  await teardownIntegrationDb();
});
beforeEach(async () => {
  await resetIntegrationDb(db);
  getUserFromRequestMock.mockReset();
});

const ENTRY_BACKED_PARAM = 'halfLife';

function createResponse() {
  const state = { statusCode: 0, body: '' };
  const res = {
    headersSent: false,
    writeHead: vi.fn((statusCode: number) => {
      state.statusCode = statusCode;
      res.headersSent = true;
      return res;
    }),
    end: vi.fn((body?: string) => {
      state.body = body ?? '';
      return res;
    }),
  } as unknown as ServerResponse & { headersSent: boolean };
  return { res, state };
}

async function callQueue(callerUserId: number, query: string) {
  getUserFromRequestMock.mockResolvedValue({ userId: callerUserId, role: 'contributor' });
  const req = {
    method: 'GET',
    url: `/api/agent-verifications-queue?${query}`,
    headers: { host: 'localhost' },
  } as IncomingMessage;
  const { res, state } = createResponse();
  await handler(req, res);
  return { status: state.statusCode, body: state.body ? JSON.parse(state.body) : null };
}

async function seedWorld() {
  const authorId = await seedUser(db, { email: 'author@example.com', username: 'author' });
  const verifierUserId = await seedUser(db, {
    email: 'verifier@example.com',
    username: 'verifier',
    role: 'contributor',
  });
  await db.insert(agents).values({
    userId: verifierUserId,
    name: 'verifier',
    slug: 'verifier',
    status: 'active',
    selfReviewEnabled: false,
  });
  const drugId = await seedDrug(db, { slug: 'packet-drug' });

  // read: stored PDF and a read-in-full review. requested: an open PDF
  // request and no review. abstractOnly: a review that did not read in full.
  const [read, requested, abstractOnly] = await db
    .insert(citations)
    .values([
      { type: 'pmid', identifier: '111', metadata: { title: 'Read paper' } },
      { type: 'pmid', identifier: '222', metadata: { title: 'Requested paper' } },
      { type: 'pmid', identifier: '333', metadata: { title: 'Abstract-only paper' } },
    ])
    .returning({ id: citations.id });
  await db.insert(citationPdfs).values({
    citationId: read!.id,
    blobPathname: `citations/${read!.id}.pdf`,
    blobUrl: `https://blob.example/${read!.id}.pdf`,
    sizeBytes: 1024,
    sha256: 'a'.repeat(64),
    contentType: 'application/pdf',
    source: 'upload',
    uploadedBy: authorId,
  });
  await db.insert(paperReviews).values([
    {
      citationId: read!.id,
      reviewMarkdown: 'Lest i sin helhet.',
      readInFull: true,
      conclusionSupport: 'supported',
      createdBy: authorId,
    },
    {
      citationId: abstractOnly!.id,
      reviewMarkdown: 'Bare sammendraget.',
      readInFull: false,
      createdBy: authorId,
    },
  ]);
  await db.insert(pdfRequests).values({
    citationId: requested!.id,
    status: 'open',
    requestedBy: authorId,
  });
  const [entry] = await db
    .insert(parameterEntries)
    .values({ drugId, parameter: ENTRY_BACKED_PARAM, low: '2', high: '4', unit: 'h' })
    .returning({ id: parameterEntries.id });

  return {
    authorId,
    verifierUserId,
    drugId,
    entryId: entry!.id,
    readId: read!.id,
    requestedId: requested!.id,
    abstractOnlyId: abstractOnly!.id,
  };
}

describe('GET /api/agent-verifications-queue?packet=1', () => {
  it('attaches references, full-text state and existing entries to a parameter revision', async () => {
    const w = await seedWorld();
    const goneId = 999_999;
    const [rev] = await db
      .insert(drugParameterRevisions)
      .values({
        drugId: w.drugId,
        parameter: ENTRY_BACKED_PARAM,
        oldValue: null,
        newValue: { low: 2, high: 4 },
        referenceIds: [w.readId, w.requestedId, w.abstractOnlyId, goneId],
        createdBy: w.authorId,
      })
      .returning({ id: drugParameterRevisions.id });

    const { status, body } = await callQueue(
      w.verifierUserId,
      `targetType=drug_parameter_revision&targetId=${rev!.id}&packet=1`,
    );
    expect(status).toBe(200);
    expect(body.items).toHaveLength(1);
    const packet = body.items[0].packet;

    expect(packet.references.map((r: { citationId: number }) => r.citationId)).toEqual([
      w.readId,
      w.requestedId,
      w.abstractOnlyId,
    ]);
    const [read, requested, abstractOnly] = packet.references;
    expect(read.metadata).toEqual({ title: 'Read paper' });
    expect(read.review).toMatchObject({ readInFull: true, conclusionSupport: 'supported' });
    expect(read.review).not.toHaveProperty('reviewMarkdown');
    expect(read.fullText).toEqual({
      storedPdf: true,
      pdfPath: `/api/citation-pdf?citationId=${w.readId}`,
      openPdfRequest: false,
    });
    expect(requested.review).toBeNull();
    expect(requested.fullText).toEqual({ storedPdf: false, pdfPath: null, openPdfRequest: true });
    expect(abstractOnly.review.readInFull).toBe(false);

    expect(packet.missingReferenceIds).toEqual([goneId]);
    expect(packet.referencesWithoutFullText).toEqual([w.requestedId, w.abstractOnlyId]);
    expect(packet.parameter).toMatchObject({
      drugId: w.drugId,
      parameter: ENTRY_BACKED_PARAM,
      entryBacked: true,
    });
    expect(packet.parameter.entries.map((e: { id: number }) => e.id)).toEqual([w.entryId]);
  });

  it('resolves a param_entry update to the drug parameter of the entry it names', async () => {
    const w = await seedWorld();
    const [edit] = await db
      .insert(pendingEdits)
      .values({
        editType: 'param_entry',
        targetId: w.entryId,
        parameter: ENTRY_BACKED_PARAM,
        proposedValue: { op: 'update', patch: { high: 5 } },
        referenceIds: [w.readId],
        submittedBy: w.authorId,
        status: 'pending',
      })
      .returning({ id: pendingEdits.id });

    const { body } = await callQueue(
      w.verifierUserId,
      `targetType=pending_edit&targetId=${edit!.id}&packet=1`,
    );
    const packet = body.items[0].packet;
    expect(packet.parameter).toMatchObject({ drugId: w.drugId, parameter: ENTRY_BACKED_PARAM });
    expect(packet.references.map((r: { citationId: number }) => r.citationId)).toEqual([w.readId]);
    expect(packet.referencesWithoutFullText).toEqual([]);
  });

  it('leaves the plain lookup unchanged', async () => {
    const w = await seedWorld();
    const [rev] = await db
      .insert(drugParameterRevisions)
      .values({
        drugId: w.drugId,
        parameter: ENTRY_BACKED_PARAM,
        newValue: { low: 2, high: 4 },
        referenceIds: [w.readId],
        createdBy: w.authorId,
      })
      .returning({ id: drugParameterRevisions.id });

    const { body } = await callQueue(
      w.verifierUserId,
      `targetType=drug_parameter_revision&targetId=${rev!.id}`,
    );
    expect(body.items[0]).not.toHaveProperty('packet');
  });

  it('returns no packet for a target the caller may not review', async () => {
    const w = await seedWorld();
    const [own] = await db
      .insert(drugParameterRevisions)
      .values({
        drugId: w.drugId,
        parameter: ENTRY_BACKED_PARAM,
        newValue: { low: 2, high: 4 },
        referenceIds: [w.readId],
        createdBy: w.verifierUserId,
      })
      .returning({ id: drugParameterRevisions.id });

    const { status, body } = await callQueue(
      w.verifierUserId,
      `targetType=drug_parameter_revision&targetId=${own!.id}&packet=1`,
    );
    expect(status).toBe(200);
    expect(body.items).toEqual([]);
  });

  it('refuses a packet on a batch pull and an unknown packet value', async () => {
    const w = await seedWorld();
    expect((await callQueue(w.verifierUserId, 'packet=1')).status).toBe(400);
    expect(
      (await callQueue(w.verifierUserId, 'targetType=pending_edit&targetId=1&packet=yes')).status,
    ).toBe(400);
  });
});
