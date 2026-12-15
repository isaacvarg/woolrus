import { approvers } from "./approvals";
import { boxes, boxGroups } from "./boxes";
import { carriers } from "./carriers";
import { combine } from "./combine";
import { freight, freightCarriers } from "./freight";
import { freightPaperwork } from "./freight-paperwork";
import { inserts } from "./inserts";
import { invitations } from "./invitations";
import { issues } from "./issues";
import { kitSuggestionRoutes, kits } from "./kits";
import { lumexia } from "./lumexia";
import { me } from "./me";
import { notes } from "./notes";
import { operations } from "./operations";
import { orders } from "./orders";
import { packChecks } from "./pack-checks";
import { packing } from "./packing";
import { pickGroups } from "./pick-groups";
import { pickBatches, picking } from "./picking";
import { priorityRules } from "./priority-rules";
import { qa } from "./qa";
import { rateLab } from "./rate-lab";
import { reports } from "./reports";
import { returns } from "./returns";
import { settings } from "./settings";
import { shipping } from "./shipping";
import { station, stations } from "./stations";
import { sync } from "./sync";
import { users } from "./users";
import { voids } from "./voids";
import { zoneRules, zones } from "./zones";

export * from "./approvals";
export * from "./base";
export * from "./boxes";
export * from "./carriers";
export * from "./combine";
export * from "./freight";
export * from "./freight-paperwork";
export * from "./inserts";
export * from "./invitations";
export * from "./issues";
export * from "./kits";
export * from "./lumexia";
export * from "./me";
export * from "./notes";
export * from "./operations";
export * from "./order-activity";
export * from "./orders";
export * from "./pack-checks";
export * from "./package-measures";
export * from "./packing";
export * from "./pick-groups";
export * from "./picking";
export * from "./priority-rules";
export * from "./qa";
export * from "./rate-lab";
export * from "./rate-lab-real-orders";
export * from "./rate-lab-run";
export * from "./rate-lab-trends";
export * from "./reports";
export * from "./returns";
export * from "./rule-conditions";
export * from "./settings";
export * from "./shipping";
export * from "./stations";
export * from "./sync";
export * from "./users";
export * from "./voids";
export * from "./zones";

/**
 * The whole API surface. Web and (later) Android clients are generated or typed from this;
 * apps/web implements it. Adding a procedure here is the only way to add an endpoint.
 */
export const contract = {
  me,
  boxes,
  boxGroups,
  settings,
  orders,
  combine,
  notes,
  picking,
  packing,
  packChecks,
  qa,
  pickBatches,
  pickGroups,
  kits: { ...kits, ...kitSuggestionRoutes },
  inserts,
  priorityRules,
  zoneRules,
  sync,
  users,
  invitations,
  stations,
  station,
  approvers,
  voids,
  issues,
  returns,
  carriers,
  operations,
  shipping,
  rateLab,
  lumexia,
  reports,
  zones,
  freight,
  freightCarriers,
  freightPaperwork,
};
export type Contract = typeof contract;
