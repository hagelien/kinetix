import {
  DRUG_PARAMETERS,
  isDrugParameterId,
  type ParameterGroupId,
} from './drugParameters';
import { isDrugBlockId, type DrugBlockId } from './drugBlocks';

/**
 * The parameter boxes of a drug page, in the order the page shows them. Each
 * id names one box (once a tab of its own, hence the name).
 */
export const MONOGRAPH_TAB_IDS = [
  'chemistry',
  'pharmacodynamics',
  'pharmacokinetics',
  'metabolism',
  'dose_exposure',
  'interpretive_concentrations',
  'analytics_detection',
  'postmortem',
] as const satisfies readonly ('metabolism' | ParameterGroupId)[];

export type MonographTabId = (typeof MONOGRAPH_TAB_IDS)[number];

export const DEFAULT_MONOGRAPH_TAB: MonographTabId = 'chemistry';

const TAB_LABEL_KEYS: Record<MonographTabId, string> = {
  // The first tab carries the drug's identity block (names, aliases, CID)
  // as well as its chemistry parameters, so it is labelled as an overview.
  chemistry: 'monographTabs.overview',
  pharmacodynamics: 'parameterGroups.pharmacodynamics',
  pharmacokinetics: 'parameterGroups.pharmacokinetics',
  metabolism: 'sidebar.metabolism',
  dose_exposure: 'parameterGroups.doseExposure',
  interpretive_concentrations: 'parameterGroups.interpretiveConcentrations',
  analytics_detection: 'parameterGroups.analyticsDetection',
  postmortem: 'parameterGroups.postmortem',
};

export function monographTabLabelKey(tab: MonographTabId): string {
  return TAB_LABEL_KEYS[tab];
}

export function isMonographTabId(value: unknown): value is MonographTabId {
  return (
    typeof value === 'string' &&
    (MONOGRAPH_TAB_IDS as readonly string[]).includes(value)
  );
}

const BLOCK_TABS: Record<DrugBlockId, MonographTabId> = {
  metabolism: 'metabolism',
  pharmacodynamics: 'pharmacodynamics',
  // The model structure is a sub-section of the pharmacokinetics box.
  modelStructure: 'pharmacokinetics',
};

/**
 * The tab a parameter's box lives on, so a deep link to a parameter's
 * history or discussion opens the page where that parameter is shown.
 * Parameters without a group (names, aliases, CID) sit on chemistry.
 */
export function tabForParameter(parameter: string): MonographTabId | null {
  // A whole-block thread (metabolism, mechanisms, model structure) opens the
  // tab that renders that block.
  if (isDrugBlockId(parameter)) return BLOCK_TABS[parameter];
  if (!isDrugParameterId(parameter)) return null;
  const group = DRUG_PARAMETERS[parameter].group;
  return group && isMonographTabId(group) ? group : DEFAULT_MONOGRAPH_TAB;
}
