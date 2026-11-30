import { defineActions, field } from "./types";

// Freight (SPEC-freight): the booking's life and the pallet paperwork. Booking actions are bare
// verbs, so their keys carry the entity type. The customer note's text never goes in the feed
// (`details: false`): it names the customer.

const bol = (row: { after: Parameters<typeof field>[0] }) => ({
  params: { bol: field(row.after, "bolNumber") },
});

export const freightActions = defineActions({
  "FreightBooking.create": { category: "shipping", groups: false },
  "FreightBooking.reopen": { category: "shipping", groups: false },
  "FreightBooking.book": { category: "shipping", groups: false, describe: bol },
  "FreightBooking.update": { category: "shipping", groups: true, describe: bol },
  "FreightBooking.requote": { category: "shipping", groups: false },
  "FreightBooking.cancel": { category: "shipping", groups: false },
  "FreightBooking.pickUp": { category: "shipping", groups: false },
  "FreightBooking.noteDraft.update": { category: "shipping", groups: true, details: false },
  "FreightBooking.noteDraft.reset": { category: "shipping", groups: false, details: false },
  "FreightBooking.note.send": { category: "shipping", groups: false, details: false },
  "FreightBooking.note.skip": { category: "shipping", groups: false, details: false },
  "freightPaperwork.print": { category: "shipping", groups: false },
});
