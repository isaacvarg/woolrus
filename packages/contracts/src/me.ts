import { z } from "zod";
import { base, Id } from "./base";

export const Role = z.enum([
  "ADMIN",
  "PICKER",
  "PACKER",
  "QA",
  "SHIPPER",
  "RATE_LAB",
  "REPORTS",
  "SCHEDULER",
]);
export type Role = z.infer<typeof Role>;

export const Locale = z.enum(["en", "es"]);
export const Theme = z.enum(["SYSTEM", "LIGHT", "DARK", "HIGH_CONTRAST"]);
/** The pack screen's box picker columns (SPEC-packing A2). */
export const BoxPickerColumns = z.union([z.literal(1), z.literal(2)]);
export type BoxPickerColumns = z.infer<typeof BoxPickerColumns>;

/** FR-SET-03: saved on the user, so they follow them to every device and station. */
export const Preferences = z.object({
  locale: Locale,
  theme: Theme,
  sidebarCollapsed: z.boolean(),
  boxPickerColumns: BoxPickerColumns,
});
export type Preferences = z.infer<typeof Preferences>;

export const UpdatePreferencesInput = Preferences.partial();
export type UpdatePreferencesInput = z.infer<typeof UpdatePreferencesInput>;

export const Me = z.object({
  id: Id,
  name: z.string(),
  /** Null for a station-only user, who has no real address (SPEC-identity amendment 1). */
  email: z.string().nullable(),
  image: z.string().nullable(),
  roles: z.array(Role),
  permissions: z.array(z.string()),
  locale: Locale,
  theme: Theme,
  sidebarCollapsed: z.boolean(),
  boxPickerColumns: BoxPickerColumns,
  stationId: Id.nullable(),
  /** The station this request acts from, if any: the nav shows it, and Lock instead of Log out. */
  stationName: z.string().nullable(),
  /** On a station: when it locks itself unless there is input before then. Null off a station, or on a station set to never lock. */
  idleLockAt: z.date().nullable(),
});
export type Me = z.infer<typeof Me>;

export const me = {
  get: base
    .route({ method: "GET", path: "/me", tags: ["Me"], summary: "The signed-in user" })
    .output(Me),

  updatePreferences: base
    .route({
      method: "PATCH",
      path: "/me/preferences",
      tags: ["Me"],
      summary: "Change the signed-in user's language, theme, sidebar or box picker columns",
    })
    .input(UpdatePreferencesInput)
    .output(Preferences),
};
