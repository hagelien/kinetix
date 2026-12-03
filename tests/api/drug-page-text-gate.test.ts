import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Drug pages carry parameters only. The pending-edit routes and the whole-page
 * update route refuse new or changed text on one; standalone wiki pages keep
 * theirs.
 */

const { getDbMock, authMock, callerCanMock, pageTypeRow } = vi.hoisted(() => ({
  getDbMock: vi.fn(),
  authMock: vi.fn(),
  callerCanMock: vi.fn(),
  pageTypeRow: { current: [] as Array<{ pageType: string }> },
}));

vi.mock('../../api/_lib/db.js', async (orig) => ({
  ...(await orig()),
  getDb: getDbMock,
  getConfigDb: getDbMock,
}));
vi.mock('../../api/_lib/auth.js', () => ({
  getUserFromRequest: authMock,
  requestHasAuthCookie: () => true,
}));
vi.mock('../../api/_lib/permissions-store.js', async (orig) => ({
  ...(await orig()),
  callerCan: callerCanMock,
  callerCanReadWikiPage: async () => true,
}));
vi.mock('../../api/_lib/agent-verifications.js', async (orig) => ({
  ...(await orig()),
  isActiveAgentUser: async () => false,
}));

import {
  DRUG_PAGE_CONTENT,
  contentForNewPage,
  editAddsDrugPageText,
} from '../../api/_lib/drug-page-text.ts';
import pendingEditsHandler from '../../api/pending-edits.ts';
import wikiPagesHandler from '../../api/wiki/pages.ts';

/** Every `select ... limit(1)` answers with the page row under test. */
function mockDb() {
  const limit = vi.fn(async () => pageTypeRow.current);
  const where = vi.fn(() =>
    Object.assign(Promise.resolve(pageTypeRow.current), { limit }),
  );
  const from = vi.fn(() => ({ where }));
  const select = vi.fn(() => ({ from }));
  const insert = vi.fn(() => {
    throw new Error('no write expected');
  });
  getDbMock.mockReturnValue({ select, insert });
  return { select, insert };
}

function createRequest(
  method: string,
  url: string,
  body: unknown,
): IncomingMessage {
  const raw = JSON.stringify(body);
  const req = Readable.from([raw]) as IncomingMessage;
  req.method = method;
  req.url = url;
  req.headers = {
    host: 'localhost',
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(raw)),
  };
  return req;
}

function createResponse() {
  const state = { statusCode: 200, body: '' };
  const res = {
    headersSent: false,
    writeHead: vi.fn((statusCode: number) => {
      state.statusCode = statusCode;
      return res;
    }),
    setHeader: vi.fn(),
    end: vi.fn((body?: string) => {
      state.body = body ?? '';
      return res;
    }),
  } as unknown as ServerResponse;
  return { res, state };
}

const removeFact = {
  editType: 'wiki_fact',
  targetId: 42,
  sectionId: 'pk',
  factOperation: 'remove',
  factTargetAnchor: { factId: 'aaaa-bbbb' },
};

beforeEach(() => {
  getDbMock.mockReset();
  authMock.mockReset();
  callerCanMock.mockReset();
  callerCanMock.mockResolvedValue(true);
  authMock.mockResolvedValue({ userId: 5, id: 5, role: 'admin' });
  pageTypeRow.current = [{ pageType: 'drug_monograph' }];
});

describe('editAddsDrugPageText', () => {
  it('flags text edits that target a drug page', async () => {
    mockDb();
    for (const editType of ['wiki_fact', 'wiki_section', 'wiki_page']) {
      expect(await editAddsDrugPageText(editType, 42)).toBe(true);
    }
  });

  it('leaves standalone pages, parameters and new pages alone', async () => {
    const { select } = mockDb();
    pageTypeRow.current = [{ pageType: 'topic' }];
    expect(await editAddsDrugPageText('wiki_fact', 42)).toBe(false);

    pageTypeRow.current = [{ pageType: 'drug_monograph' }];
    select.mockClear();
    // New drugs are still created through a wiki_new draft.
    expect(await editAddsDrugPageText('wiki_new', null)).toBe(false);
    expect(await editAddsDrugPageText('parameter', 42)).toBe(false);
    expect(select).not.toHaveBeenCalled();
  });
});

describe('contentForNewPage', () => {
  const prose = { type: 'doc', content: [{ type: 'paragraph' }] };

  it('creates a drug page empty, whatever text was sent', () => {
    expect(contentForNewPage('drug_monograph', prose)).toBe(DRUG_PAGE_CONTENT);
    expect(DRUG_PAGE_CONTENT).toEqual({ type: 'doc', content: [] });
  });

  it('keeps the text of a standalone page', () => {
    expect(contentForNewPage('topic', prose)).toBe(prose);
    expect(contentForNewPage('entity_monograph', prose)).toBe(prose);
  });
});

describe('POST /api/pending-edits', () => {
  it('refuses a fact edit on a drug page', async () => {
    const { insert } = mockDb();
    const { res, state } = createResponse();

    await pendingEditsHandler(
      createRequest('POST', '/api/pending-edits', removeFact),
      res,
    );

    expect(state.statusCode).toBe(422);
    expect(JSON.parse(state.body)).toMatchObject({
      code: 'drug_page_text_retired',
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it('lets a fact edit on a standalone page past the gate', async () => {
    mockDb();
    pageTypeRow.current = [{ pageType: 'topic' }];
    const { res, state } = createResponse();

    await pendingEditsHandler(
      createRequest('POST', '/api/pending-edits', removeFact),
      res,
    ).catch(() => undefined);

    expect(state.body).not.toContain('drug_page_text_retired');
  });
});

describe('PUT /api/wiki/pages', () => {
  it('refuses new text on a drug page', async () => {
    const { insert } = mockDb();
    const { res, state } = createResponse();

    await wikiPagesHandler(
      createRequest('PUT', '/api/wiki/pages?slug=paracetamol', {
        content: { type: 'doc', content: [] },
      }),
      res,
    );

    expect(state.statusCode).toBe(422);
    expect(JSON.parse(state.body)).toMatchObject({
      code: 'drug_page_text_retired',
    });
    expect(insert).not.toHaveBeenCalled();
  });

  it('refuses turning a standalone page into a drug page with text', async () => {
    mockDb();
    pageTypeRow.current = [{ pageType: 'topic' }];
    const { res, state } = createResponse();

    await wikiPagesHandler(
      createRequest('PUT', '/api/wiki/pages?slug=opioids', {
        content: { type: 'doc', content: [] },
        pageType: 'drug_monograph',
        drugCid: 7,
      }),
      res,
    );

    expect(state.statusCode).toBe(422);
    expect(JSON.parse(state.body)).toMatchObject({
      code: 'drug_page_text_retired',
    });
  });
});
