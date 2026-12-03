/**
 * The review queues serve only targets whose verdict can still change what a
 * reader sees (api/_lib/live-review-targets.ts): a parameter revision that a
 * newer revision of the same drug parameter replaced, and text on a drug page,
 * are left out of the batch queue and the escalation feed. A lookup by id keeps
 * serving them, so a case file or reconsideration already in flight still
 * resolves its target.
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
  disputes,
  drugParameterRevisions,
  pdfRequests,
  pendingEdits,
  wikiPages,
  wikiRevisions,
} from '../../db/schema.js';
import queueHandler from '../../api/agent-verifications-queue.js';
import escalationHandler from '../../api/agent-escalation-queue.js';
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

const HOUR = 60 * 60_000;
const hoursAgo = (h: number) => new Date(Date.now() - h * HOUR);
const CONTENT = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Påstand' }] }],
};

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

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<unknown>;

async function call(handler: Handler, callerUserId: number, url: string) {
  getUserFromRequestMock.mockResolvedValue({ userId: callerUserId, role: 'contributor' });
  const req = { method: 'GET', url, headers: { host: 'localhost' } } as IncomingMessage;
  const { res, state } = createResponse();
  await handler(req, res);
  return { status: state.statusCode, body: state.body ? JSON.parse(state.body) : null };
}

function targetIds(body: { items: Array<{ targetType: string; targetId: number }> }, type: string) {
  return body.items.filter((i) => i.targetType === type).map((i) => i.targetId);
}

async function seedPeople() {
  const authorId = await seedUser(db, { email: 'author@example.com', username: 'author' });
  const verifierUserId = await seedUser(db, {
    email: 'verifier@example.com',
    username: 'verifier',
    role: 'contributor',
  });
  await db
    .insert(agents)
    .values({
      userId: verifierUserId,
      name: 'verifier-agent',
      slug: 'verifier-agent',
      status: 'active',
      selfReviewEnabled: false,
    });
  return { authorId, verifierUserId };
}

async function seedRevisionPair(authorId: number) {
  const drugId = await seedDrug(db, { slug: 'live-target-drug' });
  const rows = await db
    .insert(drugParameterRevisions)
    .values([
      {
        drugId,
        parameter: 'clearance',
        oldValue: null,
        newValue: { median: 1 },
        referenceIds: [],
        createdBy: authorId,
        createdAt: hoursAgo(3),
      },
      {
        drugId,
        parameter: 'clearance',
        oldValue: { median: 1 },
        newValue: { median: 2 },
        referenceIds: [],
        createdBy: authorId,
        createdAt: hoursAgo(2),
      },
    ])
    .returning({ id: drugParameterRevisions.id });
  return { replacedId: rows[0]!.id, liveId: rows[1]!.id };
}

async function seedPage(authorId: number, slug: string, pageType?: string) {
  const [page] = await db
    .insert(wikiPages)
    .values({
      slug,
      title: slug,
      content: CONTENT,
      status: 'published',
      createdBy: authorId,
      updatedBy: authorId,
      ...(pageType ? { pageType } : {}),
    })
    .returning({ id: wikiPages.id });
  return page!.id;
}

describe('agent verification queue — live targets only', () => {
  it('serves the live revision of a drug parameter, not the one it replaced', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const { replacedId, liveId } = await seedRevisionPair(authorId);

    const { status, body } = await call(
      queueHandler,
      verifierUserId,
      '/api/agent-verifications-queue?targetType=drug_parameter_revision',
    );
    expect(status).toBe(200);
    const ids = targetIds(body, 'drug_parameter_revision');
    expect(ids).toContain(liveId);
    expect(ids).not.toContain(replacedId);
  });

  it('still hydrates a replaced revision looked up by id', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const { replacedId } = await seedRevisionPair(authorId);

    const { body } = await call(
      queueHandler,
      verifierUserId,
      `/api/agent-verifications-queue?targetType=drug_parameter_revision&targetId=${replacedId}`,
    );
    expect(targetIds(body, 'drug_parameter_revision')).toEqual([replacedId]);
  });

  it('leaves out wiki revisions on a drug page and keeps those on a topic page', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const drugPageId = await seedPage(authorId, 'drug-page', 'drug_monograph');
    const topicPageId = await seedPage(authorId, 'topic-page');
    const [drugRev, topicRev] = await db
      .insert(wikiRevisions)
      .values([
        { pageId: drugPageId, content: CONTENT, createdBy: authorId, createdAt: hoursAgo(2) },
        { pageId: topicPageId, content: CONTENT, createdBy: authorId, createdAt: hoursAgo(2) },
      ])
      .returning({ id: wikiRevisions.id });

    const { body } = await call(
      queueHandler,
      verifierUserId,
      '/api/agent-verifications-queue?targetType=wiki_revision',
    );
    const ids = targetIds(body, 'wiki_revision');
    expect(ids).toContain(topicRev!.id);
    expect(ids).not.toContain(drugRev!.id);
  });

  it('leaves out pending text edits on a drug page and keeps those on a topic page', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const drugPageId = await seedPage(authorId, 'drug-page-2', 'drug_monograph');
    const topicPageId = await seedPage(authorId, 'topic-page-2');
    const [drugEdit, topicEdit] = await db
      .insert(pendingEdits)
      .values(
        [drugPageId, topicPageId].map((targetId) => ({
          editType: 'wiki_page',
          targetId,
          proposedValue: CONTENT,
          submittedBy: authorId,
          status: 'pending',
          submittedAt: hoursAgo(2),
        })),
      )
      .returning({ id: pendingEdits.id });

    const { body } = await call(
      queueHandler,
      verifierUserId,
      '/api/agent-verifications-queue?targetType=pending_edit',
    );
    const ids = targetIds(body, 'pending_edit');
    expect(ids).toContain(topicEdit!.id);
    expect(ids).not.toContain(drugEdit!.id);
  });
});

describe('agent escalation queue — live targets only', () => {
  it('lists an open dispute on the live revision, not one on the revision it replaced', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const disputerId = await seedUser(db, { email: 'disputer@example.com', username: 'disputer' });
    const { replacedId, liveId } = await seedRevisionPair(authorId);
    await db.insert(disputes).values(
      [replacedId, liveId].map((targetId) => ({
        targetType: 'drug_parameter_revision',
        targetId,
        createdBy: disputerId,
        source: 'human',
        reasonMd: 'This clearance does not match the cited population.',
        status: 'open',
      })),
    );

    const { status, body } = await call(escalationHandler, verifierUserId, '/api/agent-escalation-queue');
    expect(status).toBe(200);
    const ids = targetIds(body, 'drug_parameter_revision');
    expect(ids).toContain(liveId);
    expect(ids).not.toContain(replacedId);
  });
});

describe('review queues — targets whose every cited paper is awaited', () => {
  async function seedCitations(authorId: number) {
    const [awaited, alsoAwaited, open] = await db
      .insert(citations)
      .values([
        { type: 'pmid', identifier: '501' },
        { type: 'pmid', identifier: '502' },
        { type: 'pmid', identifier: '503' },
      ])
      .returning({ id: citations.id });
    await db.insert(pdfRequests).values([
      { citationId: awaited!.id, status: 'open', requestedBy: authorId },
      { citationId: alsoAwaited!.id, status: 'open', requestedBy: authorId },
    ]);
    return { awaitedId: awaited!.id, alsoAwaitedId: alsoAwaited!.id, openId: open!.id };
  }

  async function seedRevision(authorId: number, parameter: string, referenceIds: number[]) {
    const drugId = await seedDrug(db, { slug: `awaited-${parameter}` });
    const [rev] = await db
      .insert(drugParameterRevisions)
      .values({
        drugId,
        parameter,
        newValue: { median: 1 },
        referenceIds,
        createdBy: authorId,
        createdAt: hoursAgo(2),
      })
      .returning({ id: drugParameterRevisions.id });
    return rev!.id;
  }

  it('holds back a revision until one of its papers is stored', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const c = await seedCitations(authorId);
    const allAwaited = await seedRevision(authorId, 'clearance', [c.awaitedId, c.alsoAwaitedId]);
    const oneReadable = await seedRevision(authorId, 'halfLife', [c.awaitedId, c.openId]);
    const uncited = await seedRevision(authorId, 'proteinBinding', []);

    const url = '/api/agent-verifications-queue?targetType=drug_parameter_revision';
    let ids = targetIds((await call(queueHandler, verifierUserId, url)).body, 'drug_parameter_revision');
    expect(ids).not.toContain(allAwaited);
    expect(ids).toContain(oneReadable);
    expect(ids).toContain(uncited);

    // A lookup by id still serves it.
    const { body } = await call(
      queueHandler,
      verifierUserId,
      `/api/agent-verifications-queue?targetType=drug_parameter_revision&targetId=${allAwaited}`,
    );
    expect(targetIds(body, 'drug_parameter_revision')).toEqual([allAwaited]);

    await db.insert(citationPdfs).values({
      citationId: c.alsoAwaitedId,
      blobPathname: `citations/${c.alsoAwaitedId}.pdf`,
      blobUrl: `https://blob.example/${c.alsoAwaitedId}.pdf`,
      sizeBytes: 1024,
      sha256: 'b'.repeat(64),
      contentType: 'application/pdf',
      source: 'upload',
      uploadedBy: authorId,
    });
    ids = targetIds((await call(queueHandler, verifierUserId, url)).body, 'drug_parameter_revision');
    expect(ids).toContain(allAwaited);
  });

  it('reads the legacy singular reference id of a pending edit', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const c = await seedCitations(authorId);
    const drugId = await seedDrug(db, { slug: 'awaited-pending' });
    const [legacy, current] = await db
      .insert(pendingEdits)
      .values([
        {
          editType: 'parameter',
          targetId: drugId,
          parameter: 'clearance',
          proposedValue: { median: 1 },
          referenceId: c.awaitedId,
          referenceIds: [],
          submittedBy: authorId,
          status: 'pending',
          submittedAt: hoursAgo(2),
        },
        {
          editType: 'parameter',
          targetId: drugId,
          parameter: 'halfLife',
          proposedValue: { median: 1 },
          referenceIds: [c.openId],
          submittedBy: authorId,
          status: 'pending',
          submittedAt: hoursAgo(2),
        },
      ])
      .returning({ id: pendingEdits.id });

    const ids = targetIds(
      (await call(queueHandler, verifierUserId, '/api/agent-verifications-queue?targetType=pending_edit')).body,
      'pending_edit',
    );
    expect(ids).not.toContain(legacy!.id);
    expect(ids).toContain(current!.id);
  });

  it('keeps an awaited revision out of the escalation feed', async () => {
    const { authorId, verifierUserId } = await seedPeople();
    const disputerId = await seedUser(db, { email: 'disputer2@example.com', username: 'disputer2' });
    const c = await seedCitations(authorId);
    const awaited = await seedRevision(authorId, 'clearance', [c.awaitedId]);
    const readable = await seedRevision(authorId, 'halfLife', [c.openId]);
    await db.insert(disputes).values(
      [awaited, readable].map((targetId) => ({
        targetType: 'drug_parameter_revision',
        targetId,
        createdBy: disputerId,
        source: 'human',
        reasonMd: 'This value does not match the cited population.',
        status: 'open',
      })),
    );

    const ids = targetIds(
      (await call(escalationHandler, verifierUserId, '/api/agent-escalation-queue')).body,
      'drug_parameter_revision',
    );
    expect(ids).toContain(readable);
    expect(ids).not.toContain(awaited);
  });
});
