import { describe, expect, it } from "vitest";
import {
  type Actor,
  assertCan,
  can,
  permissionsFor,
  shippingActor,
  systemActor,
} from "./permissions";

const actor = (roles: Actor["roles"]): Actor => ({ userId: "u", roles, stationId: null });

describe("permissions", () => {
  it("denies by default", () => {
    expect(can(actor([]), "box.read")).toBe(false);
    expect(() => assertCan(actor([]), "box.read")).toThrowError("errors.forbidden");
  });

  it("combines roles", () => {
    const both = actor(["PICKER", "PACKER"]);
    expect(can(both, "order.pick")).toBe(true);
    expect(can(both, "order.pack")).toBe(true);
    expect(can(both, "label.purchase")).toBe(false);
  });

  it("gives admins everything", () => {
    expect(can(actor(["ADMIN"]), "settings.manage")).toBe(true);
  });

  it("lists permissions without duplicates", () => {
    const list = permissionsFor(["PICKER", "PACKER"]);
    expect(new Set(list).size).toBe(list.length);
  });

  it("lets only admins resolve external changes", () => {
    expect(can(actor(["ADMIN"]), "order.resolveExternalChange")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER"] as const) {
      expect(can(actor([role]), "order.resolveExternalChange")).toBe(false);
    }
  });

  it("lets Admin, QA and Shipper write to the customer, and everyone write notes", () => {
    for (const role of ["ADMIN", "QA", "SHIPPER"] as const) {
      expect(can(actor([role]), "note.customer")).toBe(true);
    }
    for (const role of ["PICKER", "PACKER"] as const) {
      expect(can(actor([role]), "note.customer")).toBe(false);
      expect(can(actor([role]), "note.write")).toBe(true);
      expect(can(actor([role]), "note.moderate")).toBe(false);
    }
  });

  it("lets only admins manage products", () => {
    expect(can(actor(["ADMIN"]), "product.manage")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER"] as const) {
      expect(can(actor([role]), "product.manage")).toBe(false);
    }
  });

  it("lets only admins see and act on failed jobs", () => {
    expect(can(actor(["ADMIN"]), "ops.jobs")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER"] as const) {
      expect(can(actor([role]), "ops.jobs")).toBe(false);
    }
  });

  it("lets QA and Admin void labels, but not Shipper or Packer", () => {
    expect(can(actor(["QA"]), "label.void")).toBe(true);
    expect(can(actor(["ADMIN"]), "label.void")).toBe(true);
    for (const role of ["PICKER", "PACKER", "SHIPPER"] as const) {
      expect(can(actor([role]), "label.void")).toBe(false);
    }
  });

  it("lets Shipper, QA and Admin repack, and only Admin write off labels", () => {
    for (const role of ["SHIPPER", "QA", "ADMIN"] as const)
      expect(can(actor([role]), "order.repack")).toBe(true);
    for (const role of ["PICKER", "PACKER"] as const)
      expect(can(actor([role]), "order.repack")).toBe(false);
    expect(can(actor(["ADMIN"]), "label.writeOff")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER"] as const)
      expect(can(actor([role]), "label.writeOff")).toBe(false);
  });

  it("gives Rate Lab to Admin and the Rate Lab role only", () => {
    for (const permission of ["ratelab.use", "ratelab.manage"] as const) {
      expect(can(actor(["ADMIN"]), permission)).toBe(true);
      expect(can(actor(["RATE_LAB"]), permission)).toBe(true);
      expect(can(actor(["PICKER", "RATE_LAB"]), permission)).toBe(true);
      for (const role of ["PICKER", "PACKER", "QA", "SHIPPER"] as const) {
        expect(can(actor([role]), permission)).toBe(false);
      }
    }
    expect(can(actor(["RATE_LAB"]), "report.read")).toBe(false);
  });

  it("gives the Reports role report.read and nothing else beyond the everyone set", () => {
    expect(permissionsFor(["REPORTS"])).toEqual([
      "box.read",
      "issue.report",
      "note.write",
      "order.hold",
      "order.read",
      "report.read",
      "void.create",
    ]);
    expect(can(actor(["ADMIN"]), "report.read")).toBe(true);
    expect(can(actor(["PACKER", "REPORTS"]), "report.read")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "RATE_LAB"] as const) {
      expect(can(actor([role]), "report.read")).toBe(false);
    }
    for (const permission of ["settings.manage", "user.manage", "ratelab.use"] as const) {
      expect(can(actor(["PACKER", "REPORTS"]), permission)).toBe(false);
    }
  });

  it("gives packCheck.approve to QA and Admin only (SPEC-packing A1 criterion 27)", () => {
    expect(can(actor(["ADMIN"]), "packCheck.approve")).toBe(true);
    expect(can(actor(["QA"]), "packCheck.approve")).toBe(true);
    for (const role of ["PICKER", "PACKER", "SHIPPER", "RATE_LAB"] as const) {
      expect(can(actor([role]), "packCheck.approve")).toBe(false);
    }
  });

  it("gives lumexia.manage to Admin only", () => {
    expect(can(actor(["ADMIN"]), "lumexia.manage")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "RATE_LAB"] as const) {
      expect(can(actor([role]), "lumexia.manage")).toBe(false);
    }
  });

  it("gives zone.manage to Admin only", () => {
    expect(can(actor(["ADMIN"]), "zone.manage")).toBe(true);
    for (const role of ["PICKER", "PACKER", "QA", "SHIPPER", "RATE_LAB", "REPORTS"] as const) {
      expect(can(actor([role]), "zone.manage")).toBe(false);
    }
  });

  it("gives kit.manage to Admin only", () => {
    expect(can(actor(["ADMIN"]), "kit.manage")).toBe(true);
    for (const role of [
      "PICKER",
      "PACKER",
      "QA",
      "SHIPPER",
      "RATE_LAB",
      "REPORTS",
      "SCHEDULER",
    ] as const) {
      expect(can(actor([role]), "kit.manage")).toBe(false);
    }
  });

  it("gives insert.manage to Admin only", () => {
    expect(can(actor(["ADMIN"]), "insert.manage")).toBe(true);
    for (const role of [
      "PICKER",
      "PACKER",
      "QA",
      "SHIPPER",
      "RATE_LAB",
      "REPORTS",
      "SCHEDULER",
    ] as const) {
      expect(can(actor([role]), "insert.manage")).toBe(false);
    }
  });

  it("grants the freight permissions as in SPEC-freight's table", () => {
    const grants = {
      "freight.manage": ["ADMIN"],
      "freight.book": ["ADMIN", "SCHEDULER"],
      "freight.pickup": ["ADMIN"],
      "freight.paperwork": ["ADMIN", "QA"],
      "invoice.print": ["ADMIN", "SCHEDULER", "QA"],
    } as const;
    const roles = [
      "ADMIN",
      "PICKER",
      "PACKER",
      "QA",
      "SHIPPER",
      "RATE_LAB",
      "REPORTS",
      "SCHEDULER",
    ];
    for (const [permission, allowed] of Object.entries(grants)) {
      for (const role of roles as Actor["roles"][number][]) {
        expect(can(actor([role]), permission as keyof typeof grants), `${role} ${permission}`).toBe(
          (allowed as readonly string[]).includes(role),
        );
      }
    }
  });

  it("gives the Scheduler role freight.book and invoice.print beyond the everyone set", () => {
    expect(permissionsFor(["SCHEDULER"])).toEqual([
      "box.read",
      "freight.book",
      "invoice.print",
      "issue.report",
      "note.write",
      "order.hold",
      "order.read",
      "void.create",
    ]);
  });

  it("gives the shipping actor no user and no station", () => {
    expect(shippingActor).toMatchObject({ userId: null, stationId: null, system: "shipping" });
  });

  it("gives the system actor no user and no station", () => {
    expect(systemActor).toMatchObject({ userId: null, stationId: null, system: "store-sync" });
    expect(can(systemActor, "order.cancel")).toBe(true);
  });
});
