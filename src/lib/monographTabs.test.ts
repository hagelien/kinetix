import { describe, expect, it } from 'vitest';
import { isMonographTabId, tabForParameter } from './monographTabs';

describe('drug page boxes', () => {
  it('opens a deep-linked parameter in the box that shows it', () => {
    expect(tabForParameter('halfLife')).toBe('pharmacokinetics');
    expect(tabForParameter('analyteStability')).toBe('analytics_detection');
    // Ungrouped metadata (names, aliases) lives with the drug's identity.
    expect(tabForParameter('aliases')).toBe('chemistry');
    expect(tabForParameter('notAParameter')).toBeNull();
  });

  it("opens a whole block's discussion in the box that renders the block", () => {
    expect(tabForParameter('metabolism')).toBe('metabolism');
    expect(tabForParameter('pharmacodynamics')).toBe('pharmacodynamics');
    expect(tabForParameter('modelStructure')).toBe('pharmacokinetics');
  });

  it('recognises only known box ids', () => {
    expect(isMonographTabId('postmortem')).toBe(true);
    expect(isMonographTabId('edit')).toBe(false);
    expect(isMonographTabId(undefined)).toBe(false);
  });
});
