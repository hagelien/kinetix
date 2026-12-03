import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import type { ReactNode } from 'react';
import { WikiEdit } from './WikiEdit';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/components/AuthGuard', () => ({
  AuthGuard: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/lib/usePermissions', () => ({ useCan: () => true }));
vi.mock('@/components/wiki/WikiEditor', () => ({
  WikiEditor: () => <div data-testid="whole-page-editor" />,
}));
vi.mock('@/components/wiki/TopicSectionsEditor', () => ({
  TopicSectionsEditor: () => <div data-testid="topic-editor" />,
}));
vi.mock('@/lib/drugApi', () => ({
  fetchDrugByWikiDrugId: () => Promise.resolve({ drug: { id: 7 } }),
}));
vi.mock('@/lib/pendingEditsApi', () => ({
  fetchPendingEdits: () => Promise.resolve({ pendingEdits: [] }),
  updatePendingEdit: vi.fn(),
}));

function servePage(pageType: string) {
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve({
        json: () =>
          Promise.resolve({
            page: {
              id: 3,
              slug: 'paracetamol',
              title: 'Paracetamol',
              content: {},
              pageType,
              drugCid: pageType === 'drug_monograph' ? 7 : null,
              parentId: null,
            },
            ancestors: [],
          }),
      }),
    ),
  );
}

function renderEdit(path = '/wiki/paracetamol/edit') {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route path="/wiki/:slug/edit" element={<WikiEdit />} />
      </Routes>
    </MemoryRouter>,
  );
}

describe('WikiEdit', () => {
  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens no editor for a drug page and links back to it', async () => {
    servePage('drug_monograph');
    renderEdit('/wiki/paracetamol/edit?legacy=1');

    expect(await screen.findByText('wiki.drugPageNoText')).toBeInTheDocument();
    expect(
      screen.getByRole('link', { name: 'wiki.backToDrugPage' }),
    ).toHaveAttribute('href', '/wiki/paracetamol');
    expect(screen.queryByTestId('whole-page-editor')).toBeNull();
    expect(screen.queryByTestId('topic-editor')).toBeNull();
  });

  it('still opens the editor for a standalone page', async () => {
    servePage('topic');
    renderEdit();

    expect(await screen.findByTestId('topic-editor')).toBeInTheDocument();
  });
});
