import { Fragment, type ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom';
import { WikiPage } from './WikiPage';
import { useDrugStore } from '@/stores/drugStore';
import { MONOGRAPH_TAB_IDS, monographTabLabelKey } from '@/lib/monographTabs';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'en' },
  }),
}));

// Everything around the page's own layout is stubbed: this suite is about
// which drug the page says it shows and how its parameter boxes are laid out.
vi.mock('@/stores/authStore', () => ({
  useAuthStore: () => ({ user: null }),
}));
vi.mock('@/lib/usePermissions', () => ({ useCan: () => false }));
vi.mock('@/components/wiki/WikiRenderer', () => ({
  WikiRenderer: ({ contentHtml }: { contentHtml: string }) => (
    <div data-testid="prose" dangerouslySetInnerHTML={{ __html: contentHtml }} />
  ),
  extractFootnoteIds: () => [],
}));
// The real sidebar renders every requested section through the page's
// `renderSection`; the stub does the same with a marker for each box's
// parameters, so the page's own wrapping is what is under test.
vi.mock('@/components/wiki/DrugMonographSidebar', () => ({
  DrugMonographSidebar: ({
    sections,
    renderSection,
  }: {
    sections?: readonly string[];
    renderSection?: (id: string, content: ReactNode) => ReactNode;
  }) => (
    <div data-testid="parameter-boxes">
      {(sections ?? []).map((id) => (
        <Fragment key={id}>
          {renderSection?.(id, <span>{`params:${id}`}</span>)}
        </Fragment>
      ))}
    </div>
  ),
}));
vi.mock('@/components/wiki/FactDiscussionPanel', () => ({
  FactDiscussionPanel: ({
    factId,
    focusCommentId,
  }: {
    factId: string;
    focusCommentId?: number;
  }) => (
    <div data-testid="fact-panel">{`${factId}:${focusCommentId ?? ''}`}</div>
  ),
}));
vi.mock('@/components/wiki/DrugMetadataHeader', () => ({
  DrugMetadataHeader: () => null,
}));
vi.mock('@/components/wiki/DrugAnalyticalMethods', () => ({
  DrugAnalyticalMethods: () => null,
}));
vi.mock('@/components/wiki/DrugSeedPromptButton', () => ({
  DrugSeedPromptButton: () => null,
}));
vi.mock('@/components/wiki/DrugReferencesList', () => ({
  DrugReferencesList: () => null,
}));
vi.mock('@/lib/useDrugBibliography', () => ({
  useDrugBibliography: () => ({
    ordered: null,
    bibliographyMap: new Map(),
    refsByParameter: {},
  }),
}));
vi.mock('@/lib/verificationLevelsApi', () => ({
  fetchFactVerificationLevels: () => Promise.resolve({}),
}));
vi.mock('@/lib/pendingEditsApi', () => ({
  fetchPendingEdits: () => Promise.resolve({ pendingEdits: [] }),
}));
vi.mock('@/lib/drugIndicatorsApi', () => ({
  fetchDrugIndicators: () => Promise.resolve({ comments: {} }),
  fetchWikiPageIndicators: () => Promise.resolve({ comments: {} }),
}));
// The drug row never resolves: the page must still say which drug it is.
const drugApi = vi.hoisted(() => ({ resolves: false }));
vi.mock('@/lib/drugApi', () => ({
  fetchDrugByWikiDrugId: () =>
    drugApi.resolves
      ? Promise.resolve({ drug: { id: 7, pubchemCid: 7 } })
      : Promise.reject(new Error('unavailable')),
  drugRowToComponent: () => ({}),
}));

const page = {
  id: 3,
  slug: 'paracetamol',
  title: 'Paracetamol',
  content: {},
  contentHtml:
    '<section data-monograph-section="pk"><h2 data-monograph-section-title="pk">Farmakokinetikk</h2><p>PK text</p></section>' +
    '<section data-monograph-section="toxicity"><h2 data-monograph-section-title="toxicity">Toksisitet</h2><p class="monograph-fact" data-fact-id="f-tox">Tox text</p></section>',
  pageType: 'drug_monograph',
  drugCid: 7,
  entityId: null,
  parentId: null,
  updatedAt: '2026-09-02T10:00:00Z',
  updatedBy: null,
};

function Location() {
  const location = useLocation();
  return (
    <div data-testid="location">{`${location.pathname}${location.hash}`}</div>
  );
}

function renderAt(path: string) {
  return render(
    <MemoryRouter initialEntries={[path]}>
      <Routes>
        <Route
          path="/wiki/:slug/:tab?"
          element={
            <>
              <WikiPage />
              <Location />
            </>
          }
        />
      </Routes>
    </MemoryRouter>,
  );
}

describe('WikiPage drug page', () => {
  const originalDrugState = useDrugStore.getState();

  beforeEach(() => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve({
          status: 200,
          json: () => Promise.resolve({ page, ancestors: [], children: [] }),
        }),
      ),
    );
    vi.mocked(localStorage.getItem).mockReturnValue(null);
    // jsdom does not implement scrolling; record which box asked for it.
    Element.prototype.scrollIntoView = vi.fn();
  });

  afterEach(() => {
    drugApi.resolves = false;
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    useDrugStore.setState(originalDrugState);
  });

  it('names its own drug even while the header still shows another one', async () => {
    // The header reads the global active drug, which still describes the
    // page the reader came from until this page's row resolves.
    useDrugStore.setState({
      activeDrug: { id: '9', names: { nb: 'morfin' } } as never,
    });
    renderAt('/wiki/paracetamol');

    expect(
      await screen.findByRole('heading', { level: 1, name: 'Paracetamol' }),
    ).toHaveAttribute('data-testid', 'monograph-drug-name');
  });

  it('shows every parameter box on one page, in order, with no tab menu', async () => {
    renderAt('/wiki/paracetamol');

    await screen.findByTestId('parameter-boxes');
    const boxes = screen.getAllByTestId(/^drug-page-box-/);
    expect(boxes.map((box) => box.id)).toEqual([...MONOGRAPH_TAB_IDS]);
    for (const tab of MONOGRAPH_TAB_IDS) {
      const box = screen.getByTestId(`drug-page-box-${tab}`);
      expect(box).toHaveTextContent(`params:${tab}`);
      expect(box).toHaveAccessibleName(monographTabLabelKey(tab));
    }
  });

  it("puts each topic's prose right after its box", async () => {
    renderAt('/wiki/paracetamol');

    await screen.findByTestId('parameter-boxes');
    const [pkProse, toxProse] = screen.getAllByTestId('prose') as [
      HTMLElement,
      HTMLElement,
    ];
    expect(pkProse).toHaveTextContent('PK text');
    expect(pkProse).not.toHaveTextContent('Tox text');
    expect(toxProse).toHaveTextContent('Tox text');
    const follows = (box: Element, prose: Element) =>
      box.compareDocumentPosition(prose) & Node.DOCUMENT_POSITION_FOLLOWING;
    expect(
      follows(screen.getByTestId('drug-page-box-pharmacokinetics'), pkProse),
    ).toBeTruthy();
    expect(
      follows(screen.getByTestId('drug-page-box-metabolism'), pkProse),
    ).toBeFalsy();
    expect(
      follows(
        screen.getByTestId('drug-page-box-interpretive_concentrations'),
        toxProse,
      ),
    ).toBeTruthy();
  });

  it('sends an old tab URL to that box on the one page', async () => {
    renderAt('/wiki/paracetamol/pharmacokinetics');

    await waitFor(() =>
      expect(screen.getByTestId('location').textContent).toBe(
        '/wiki/paracetamol#pharmacokinetics',
      ),
    );
  });

  it('scrolls a deep-linked parameter into view', async () => {
    renderAt('/wiki/paracetamol?param=halfLife&view=history');

    await waitFor(() =>
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled(),
    );
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(
      screen.getByTestId('drug-page-box-pharmacokinetics'),
    );
  });

  it("scrolls a fact-comment link to the box whose topic holds the fact", async () => {
    renderAt('/wiki/paracetamol?fact=f-tox&comment=8');

    await waitFor(() =>
      expect(Element.prototype.scrollIntoView).toHaveBeenCalled(),
    );
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts).toContain(
      screen.getByTestId('drug-page-box-interpretive_concentrations'),
    );
  });

  it("forwards a fact link's comment id to the fact thread", async () => {
    drugApi.resolves = true;
    renderAt('/wiki/paracetamol?fact=f-tox&comment=8');

    expect((await screen.findByTestId('fact-panel')).textContent).toBe(
      'f-tox:8',
    );
  });
});
