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
  /** An admin asked for the refund; its WooCommerce calls run in the background. */
  "return.refund": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  /** Every WooCommerce refund of the return went through: it is closed. */
  "return.refunded": {
    category: "problems",
    groups: false,
    system: "returns",
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  /** WooCommerce refused one of the return's refunds (a declined gateway, nothing left to refund). */
  "return.refund.failed": {
    category: "problems",
    groups: false,
    system: "returns",
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  /** Closed without a refund after inspection; its restock lines go back to stock. */
  "return.close": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
  },
  /** An admin sent a failed refund call again. */
  "return.refund.retry": {
    category: "problems",
    groups: false,
    describe: (row) => ({ params: { rma: field(row.after, "rmaNumber") }, target: null }),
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
