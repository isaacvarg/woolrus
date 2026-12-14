import { defineActions, field } from "./types";

// Returns (SPEC-returns): filed under Problems, next to the issues they often start from. They
// never group: each is one decision about the order. The target is the order itself.

export const returnActions = defineActions({
  "return.start": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  "return.update": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  "return.receive": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  "return.inspect": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  /** A parcel that came without an RMA number, received as a new return. */
  "return.unannounced": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  "return.label": {
    category: "problems",
    groups: false,
    describe: (row) => ({
      params: {
        rma: field(row.after, "rmaNumber"),
        carrier: field(row.after, "carrierCode"),
        tracking: field(row.after, "trackingNumber"),
      },
      target: null,
    }),
  },
  /** Cancelled before the parcel came (`after.cancelled`), or refused after inspection. */
  "return.reject": {
    category: "problems",
    groups: false,
    describe: (row) => {
      const after = row.after as { cancelled?: unknown } | null;
      return {
        params: {
          rma: field(row.after, "rmaNumber"),
          kind: after?.cancelled === true ? "cancel" : "reject",
        },
        target: null,
      };
    },
  },
});
