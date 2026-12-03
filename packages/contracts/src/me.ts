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

/** Profile pictures (#315): checked by content on the server, then cropped square and re-encoded. */
export const AVATAR_MAX_BYTES = 10 * 1024 * 1024;
export const AVATAR_TYPES = ["image/jpeg", "image/png", "image/webp"] as const;

/**
 * A person as other views show them: their id (the initials avatar's colour comes from it), name,
 * and picture URL, or null for the initials avatar. The URL changes whenever the picture does.
 */
export const UserRef = z.object({ id: Id, name: z.string(), avatarUrl: z.string().nullable() });
export type UserRef = z.infer<typeof UserRef>;

export const SetAvatarInput = z.object({ file: z.file() });
export type SetAvatarInput = z.infer<typeof SetAvatarInput>;

export const AvatarResult = z.object({ avatarUrl: z.string().nullable() });
export type AvatarResult = z.infer<typeof AvatarResult>;

export const Me = z.object({
  id: Id,
  name: z.string(),
  /** Null for a station-only user, who has no real address (SPEC-identity amendment 1). */
  email: z.string().nullable(),
  image: z.string().nullable(),
  /** The uploaded profile picture, or null for initials. `image` (an OAuth photo) is never shown. */
  avatarUrl: z.string().nullable(),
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

  setAvatar: base
    .route({
      method: "PUT",
      path: "/me/avatar",
      tags: ["Me"],
      summary: "Upload or replace the signed-in user's profile picture (JPEG, PNG or WebP)",
    })
    .input(SetAvatarInput)
    .output(AvatarResult),

  removeAvatar: base
    .route({
      method: "DELETE",
      path: "/me/avatar",
      tags: ["Me"],
      summary: "Remove the signed-in user's profile picture",
    })
    .output(AvatarResult),
};
