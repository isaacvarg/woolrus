"use client";

// A person's profile picture, or their initials on a colour that stays the same for them (#315).
// One component for the whole app: pass any `UserRef` (`pickedBy`, the signed-in user, …).
import { useState } from "react";

export type AvatarUser = {
  /** Picks the initials' colour. Without it the name does, which changes if they're renamed. */
  id?: string;
  name: string;
  avatarUrl: string | null;
};

export type AvatarSize = "xs" | "sm" | "md" | "lg" | "xl";

const SIZES: Record<AvatarSize, string> = {
  xs: "size-5 text-[0.5rem]",
  sm: "size-6 text-[0.625rem]",
  md: "size-8 text-xs",
  lg: "size-12 text-base",
  xl: "size-24 text-3xl",
};

/** Tailwind's 700 shades: white text on each passes WCAG AA (4.5:1) in every theme. */
const COLOURS = [
  "#1d4ed8",
  "#6d28d9",
  "#be185d",
  "#b91c1c",
  "#c2410c",
  "#15803d",
  "#0f766e",
  "#4338ca",
] as const;

/** Up to two letters: the first and last words' initials. */
export function initialsOf(name: string): string {
  const words = name.trim().split(/\s+/).filter(Boolean);
  const first = words[0];
  if (!first) return "?";
  const last = words.length > 1 ? words[words.length - 1] : undefined;
  return [first, last].map((word) => (word ? ([...word][0]?.toUpperCase() ?? "") : "")).join("");
}

/** FNV-1a over the key, so the same user gets the same colour on every screen and device. */
export function avatarColour(key: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < key.length; i++) {
    hash ^= key.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return COLOURS[(hash >>> 0) % COLOURS.length] as string;
}

/**
 * Exposed as an image named after the person (`role="img"`), whether it shows the picture or the
 * initials, so screen readers say the same thing either way. A picture that fails to load falls
 * back to the initials.
 */
export function Avatar({
  user,
  size = "md",
  className = "",
}: {
  user: AvatarUser;
  size?: AvatarSize;
  className?: string;
}) {
  const [failedUrl, setFailedUrl] = useState<string | null>(null);
  const url = user.avatarUrl && user.avatarUrl !== failedUrl ? user.avatarUrl : null;
  const base = `inline-flex shrink-0 select-none items-center justify-center overflow-hidden rounded-full ${SIZES[size]} ${className}`;

  if (url) {
    return (
      <span role="img" aria-label={user.name} title={user.name} className={base}>
        {/* biome-ignore lint/performance/noImgElement: served by our own route, already sized. */}
        <img
          src={url}
          alt=""
          className="size-full object-cover"
          loading="lazy"
          decoding="async"
          onError={() => setFailedUrl(url)}
        />
      </span>
    );
  }
  return (
    <span
      role="img"
      aria-label={user.name}
      title={user.name}
      data-avatar="initials"
      className={`${base} font-semibold text-white`}
      style={{ backgroundColor: avatarColour(user.id ?? user.name) }}
    >
      <span aria-hidden="true">{initialsOf(user.name)}</span>
    </span>
  );
}
