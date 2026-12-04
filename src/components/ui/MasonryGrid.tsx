import {
  useCallback,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react';

export interface MasonryItem {
  key: string;
  node: ReactNode;
  /**
   * Span every column. The item starts below everything placed before it,
   * so it suits wide content (a table) and works best at the end of a list.
   */
  fullWidth?: boolean;
}

export interface MasonryPlacement {
  /** 0-based column; ignored for a full-width item. */
  column: number;
  /** 0-based start row, in row units. */
  row: number;
  /** Rows the item occupies, including the gap below it. */
  span: number;
}

/**
 * Row unit of the placed grid, in px. Each item spans a whole number of these
 * rows, so the gap under an item can be up to `ROW_UNIT - 1` px larger than
 * `gap`, which is invisible. A 1 px unit would be exact, but Firefox caps a
 * grid at 10 000 lines, which a long page in two columns could reach.
 */
export const MASONRY_ROW_UNIT = 4;

/** How many columns of at least `minColumnWidth` fit in `width`. */
export function masonryColumnCount(
  width: number,
  minColumnWidth: number,
  gap: number,
  maxColumns: number,
): number {
  if (!(width > 0)) return 1;
  const fit = Math.floor((width + gap) / (minColumnWidth + gap));
  return Math.max(1, Math.min(maxColumns, fit));
}

/**
 * Place items in order, each in the column that is currently shortest (the
 * leftmost on a tie). The first items therefore fill the top row from left
 * to right, and later ones drop into whichever column has room, so short
 * boxes never leave a tall box's row half empty. A full-width item starts
 * below every column and closes them all off at its bottom.
 */
export function placeMasonryItems(
  heights: readonly number[],
  fullWidth: readonly boolean[],
  columns: number,
  gap: number,
  unit: number = MASONRY_ROW_UNIT,
): MasonryPlacement[] {
  const tops = new Array<number>(Math.max(1, columns)).fill(0);
  return heights.map((height, i) => {
    const span = Math.max(1, Math.ceil((height + gap) / unit));
    if (fullWidth[i]) {
      const row = Math.max(...tops);
      tops.fill(row + span);
      return { column: 0, row, span };
    }
    let column = 0;
    for (let c = 1; c < tops.length; c++) {
      if (tops[c]! < tops[column]!) column = c;
    }
    const row = tops[column]!;
    tops[column] = row + span;
    return { column, row, span };
  });
}

function samePlacements(
  a: readonly MasonryPlacement[] | null,
  b: readonly MasonryPlacement[] | null,
): boolean {
  if (a === b) return true;
  if (!a || !b || a.length !== b.length) return false;
  return a.every(
    (p, i) =>
      p.column === b[i]!.column && p.row === b[i]!.row && p.span === b[i]!.span,
  );
}

interface Layout {
  columns: number;
  placements: MasonryPlacement[] | null;
}

interface MasonryGridProps {
  items: readonly MasonryItem[];
  /** Narrowest a column may get, in px, before the grid drops a column. */
  minColumnWidth?: number;
  maxColumns?: number;
  /** Space between items, in px, both across and down. */
  gap?: number;
  className?: string;
}

/**
 * Lays boxes of uneven height out in balanced columns (a masonry layout), as
 * many as the grid's own width allows, and as one plain column when it is
 * narrow. Items keep their document order, so reading, tab and screen-reader
 * order stay the order of `items`; only their position on screen changes.
 *
 * The layout is measured, not guessed: the grid's width sets the column
 * count, and each item's rendered height places it. Both are read again
 * whenever any of them resizes (data loading in, a section expanding, the
 * window resizing). Items are never moved between parents, so their state
 * survives a re-layout. Until a first measurement (and where there is no
 * layout at all, as in tests) the items simply stack in one column.
 */
export function MasonryGrid({
  items,
  minColumnWidth = 320,
  maxColumns = 3,
  gap = 24,
  className,
}: MasonryGridProps) {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const itemRefs = useRef<(HTMLDivElement | null)[]>([]);
  const [layout, setLayout] = useState<Layout>({
    columns: 1,
    placements: null,
  });
  const layoutRef = useRef(layout);
  layoutRef.current = layout;

  const fullWidthKey = items.map((item) => (item.fullWidth ? 1 : 0)).join('');

  const measure = useCallback(() => {
    const container = containerRef.current;
    if (!container) return;
    const current = layoutRef.current;
    const columns = masonryColumnCount(
      container.clientWidth,
      minColumnWidth,
      gap,
      maxColumns,
    );
    let next: Layout;
    if (columns !== current.columns) {
      // Item heights depend on the column width, so measure them only once
      // the new column count has rendered (the next layout effect).
      next = { columns, placements: null };
    } else if (columns === 1) {
      next = { columns, placements: null };
    } else {
      const elements = itemRefs.current.slice(0, fullWidthKey.length);
      if (
        elements.length !== fullWidthKey.length ||
        elements.some((el) => el == null)
      ) {
        return;
      }
      const heights = elements.map((el) => el!.getBoundingClientRect().height);
      const fullWidth = [...fullWidthKey].map((flag) => flag === '1');
      next = {
        columns,
        placements: placeMasonryItems(heights, fullWidth, columns, gap),
      };
    }
    if (
      next.columns !== current.columns ||
      !samePlacements(next.placements, current.placements)
    ) {
      layoutRef.current = next;
      setLayout(next);
    }
  }, [fullWidthKey, gap, maxColumns, minColumnWidth]);

  // Measure after every render, before paint, so a change in what the items
  // show is placed in the same frame it appears. `measure` only sets state
  // when the layout actually changes, so this settles in at most two passes.
  useLayoutEffect(() => {
    measure();
  });

  // ...and whenever the grid or an item resizes without a render here
  // (a child's own data arriving, an expanded section, a window resize).
  const itemKeys = items.map((item) => item.key).join('\u0000');
  useLayoutEffect(() => {
    const container = containerRef.current;
    if (!container || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(container);
    for (const el of itemRefs.current.slice(0, items.length)) {
      if (el) observer.observe(el);
    }
    return () => observer.disconnect();
    // Re-observe when the set of items changes, not on every render.
  }, [measure, itemKeys]);

  const { columns, placements } = layout;
  const placed = placements != null && placements.length === items.length;

  return (
    <div
      ref={containerRef}
      className={className}
      data-columns={columns}
      style={{
        display: 'grid',
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        columnGap: gap,
        // Placed: rows are fixed units and each item's span carries the gap
        // below it, the last one included. Unplaced: a plain stack, padded
        // at the bottom to keep the same space under the last item.
        rowGap: placed ? 0 : gap,
        gridAutoRows: placed ? MASONRY_ROW_UNIT : undefined,
        paddingBottom: placed ? undefined : gap,
      }}
    >
      {items.map((item, i) => {
        const placement = placed ? placements[i]! : null;
        return (
          <div
            key={item.key}
            ref={(el) => {
              itemRefs.current[i] = el;
            }}
            data-masonry-item={item.key}
            style={{
              // An item is as tall as its content, never stretched to the
              // rows it spans, so its measured height is its real height.
              alignSelf: 'start',
              minWidth: 0,
              gridColumn: item.fullWidth
                ? '1 / -1'
                : placement
                  ? `${placement.column + 1}`
                  : undefined,
              gridRow: placement
                ? `${placement.row + 1} / span ${placement.span}`
                : undefined,
            }}
          >
            {item.node}
          </div>
        );
      })}
    </div>
  );
}
