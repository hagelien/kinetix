import { render, screen } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import {
  MASONRY_ROW_UNIT,
  MasonryGrid,
  masonryColumnCount,
  placeMasonryItems,
} from './MasonryGrid';

describe('masonryColumnCount', () => {
  it('fits as many columns of the minimum width as the width allows, capped', () => {
    // The wiki column (max-w-6xl minus padding) is 1104 px: three columns.
    expect(masonryColumnCount(1104, 320, 24, 3)).toBe(3);
    // A tablet-width page: two.
    expect(masonryColumnCount(976, 320, 24, 3)).toBe(2);
    expect(masonryColumnCount(664, 320, 24, 3)).toBe(2);
    // A phone: one.
    expect(masonryColumnCount(390, 320, 24, 3)).toBe(1);
    expect(masonryColumnCount(4000, 320, 24, 3)).toBe(3);
  });

  it('falls back to one column when the width is unknown', () => {
    expect(masonryColumnCount(0, 320, 24, 3)).toBe(1);
    expect(masonryColumnCount(Number.NaN, 320, 24, 3)).toBe(1);
  });
});

describe('placeMasonryItems', () => {
  const unit = MASONRY_ROW_UNIT;
  const rows = (px: number) => Math.ceil((px + 24) / unit);

  it('fills the top row left to right, then drops each box into the shortest column', () => {
    const placements = placeMasonryItems(
      [100, 300, 800, 200, 120],
      [false, false, false, false, false],
      3,
      24,
    );
    expect(placements.map((p) => p.column)).toEqual([0, 1, 2, 0, 1]);
    expect(placements[0]).toEqual({ column: 0, row: 0, span: rows(100) });
    // The fourth box goes under the shortest (first) box, not into a new row.
    expect(placements[3]).toEqual({
      column: 0,
      row: rows(100),
      span: rows(200),
    });
    // The fifth: column 0 is now 100+200, column 1 is 300 — column 1 is shorter.
    expect(placements[4]!.row).toBe(rows(300));
  });

  it('prefers the leftmost column on a tie', () => {
    const placements = placeMasonryItems([100, 100, 100], [false, false, false], 2, 24);
    expect(placements.map((p) => p.column)).toEqual([0, 1, 0]);
  });

  it('starts a full-width box below every column', () => {
    const placements = placeMasonryItems(
      [100, 500, 200],
      [false, false, true],
      2,
      24,
    );
    expect(placements[2]!.row).toBe(rows(500));
  });

  it('stacks everything in one column', () => {
    const placements = placeMasonryItems([10, 20, 30], [false, false, false], 1, 24);
    expect(placements.map((p) => p.column)).toEqual([0, 0, 0]);
    expect(placements[2]!.row).toBe(rows(10) + rows(20));
  });
});

describe('MasonryGrid', () => {
  it('renders every item in document order, stacked when it cannot measure', () => {
    render(
      <MasonryGrid
        items={[
          { key: 'a', node: <p>A</p> },
          { key: 'b', node: <p>B</p> },
          { key: 'c', node: <p>C</p>, fullWidth: true },
        ]}
      />,
    );
    const texts = screen.getAllByText(/^[ABC]$/).map((el) => el.textContent);
    expect(texts).toEqual(['A', 'B', 'C']);
    const grid = screen.getByText('A').parentElement!.parentElement!;
    // jsdom has no layout: width 0 means one column and no placement.
    expect(grid.dataset.columns).toBe('1');
    expect(screen.getByText('A').parentElement!.style.gridRow).toBe('');
  });
});
