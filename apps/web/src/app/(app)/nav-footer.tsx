"use client";

import { useMutation } from "@tanstack/react-query";
import type { Preferences, UpdatePreferencesInput } from "@woolrus/contracts";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useTranslations } from "next-intl";
import { useEffect, useRef } from "react";
import { Avatar } from "@/components/ui/avatar";
import { Button } from "@/components/ui/fields";
import { Menu, MenuItem, MenuSection } from "@/components/ui/menu";
import { toast } from "@/components/ui/toast";
import { authClient } from "@/lib/auth-client";
import { useErrorMessage } from "@/lib/errors";
import { orpc } from "@/lib/orpc";
import { preferenceCookie } from "@/lib/preferences";

const locales = { en: "English", es: "Español" } as const;
const themes = ["SYSTEM", "LIGHT", "DARK", "HIGH_CONTRAST"] as const;
const columns = [1, 2] as const;
const pictureTypes = "image/jpeg,image/png,image/webp";

/**
 * Who is signed in, their preferences (FR-SET-03), sidebar collapse and Log out. Preferences save
 * on the user; a refresh then re-renders the layout in the new language and theme. On a station
 * it names the station, and Lock replaces Log out (SPEC-identity "Manual lock"). The menu also
 * uploads, replaces and removes their profile picture (#315).
 */
export function NavFooter({
  userId,
  avatarUrl,
  name,
  email,
  stationName,
  preferences,
}: {
  userId: string;
  avatarUrl: string | null;
  name: string;
  email: string | null;
  stationName: string | null;
  preferences: Preferences;
}) {
  const t = useTranslations("navFooter");
  const router = useRouter();
  const errorMessage = useErrorMessage();

  // A sign-in on a new device applies the stored preferences server-side; copy them into the
  // cookies too, so the sign-in page keeps them after Log out.
  useEffect(() => {
    // biome-ignore lint/suspicious/noDocumentCookie: the Cookie Store API is async and not in every browser yet.
    document.cookie = preferenceCookie("locale", preferences.locale);
    // biome-ignore lint/suspicious/noDocumentCookie: as above.
    document.cookie = preferenceCookie("theme", preferences.theme);
  }, [preferences.locale, preferences.theme]);

  const update = useMutation(
    orpc.me.updatePreferences.mutationOptions({
      onSuccess: () => router.refresh(),
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );
  const save = (patch: UpdatePreferencesInput) => update.mutate(patch);

  const pictureInput = useRef<HTMLInputElement>(null);
  const pictureDone = (message: string) => () => {
    toast.success(message);
    router.refresh();
  };
  const setPicture = useMutation(
    orpc.me.setAvatar.mutationOptions({
      onSuccess: pictureDone(t("pictureSaved")),
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );
  const removePicture = useMutation(
    orpc.me.removeAvatar.mutationOptions({
      onSuccess: pictureDone(t("pictureRemoved")),
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );

  const signOut = async () => {
    await authClient.signOut();
    // A full load drops every cached query of the signed-out user.
    window.location.assign("/sign-in");
  };

  const lock = useMutation(
    orpc.station.lock.mutationOptions({
      // A full load drops every cached query of the user who just locked.
      onSuccess: () => window.location.assign("/station"),
      onError: (error) => toast.error(errorMessage(error)),
    }),
  );

  return (
    <div className="flex flex-col gap-2 border-t border-base-300 pt-4">
      <div className="flex items-center gap-2 px-2">
        <Avatar user={{ id: userId, name, avatarUrl }} size="md" />
        <div className="min-w-0">
          <p className="truncate font-semibold">{name}</p>
          <p className="truncate text-sm opacity-70">
            {stationName ? t("station", { name: stationName }) : email}
          </p>
        </div>
      </div>
      {/* Opened from the menu; the server checks type and size again. */}
      <input
        ref={pictureInput}
        type="file"
        accept={pictureTypes}
        className="hidden"
        data-testid="profile-picture-input"
        onChange={(event) => {
          const file = event.currentTarget.files?.[0];
          event.currentTarget.value = "";
          if (file) setPicture.mutate({ file });
        }}
      />
      <Menu
        label={t("preferences")}
        trigger={t("preferences")}
        placement="top start"
        triggerClassName="btn-ghost btn-sm justify-start"
      >
        <MenuSection
          title={t("language")}
          selectionMode="single"
          selectedKeys={[preferences.locale]}
          onSelectionChange={(keys) => {
            const [locale] = [...keys];
            if (locale === "en" || locale === "es") save({ locale });
          }}
        >
          {Object.entries(locales).map(([id, label]) => (
            <MenuItem key={id} id={id} lang={id}>
              {label}
            </MenuItem>
          ))}
        </MenuSection>
        <MenuSection
          title={t("theme")}
          selectionMode="single"
          selectedKeys={[preferences.theme]}
          onSelectionChange={(keys) => {
            const theme = themes.find((id) => keys !== "all" && keys.has(id));
            if (theme) save({ theme });
          }}
        >
          {themes.map((id) => (
            <MenuItem key={id} id={id}>
              {t(`themes.${id}`)}
            </MenuItem>
          ))}
        </MenuSection>
        <MenuSection title={t("profilePicture")}>
          <MenuItem id="uploadPicture" onAction={() => pictureInput.current?.click()}>
            {avatarUrl ? t("replacePicture") : t("uploadPicture")}
          </MenuItem>
          {avatarUrl ? (
            <MenuItem id="removePicture" onAction={() => removePicture.mutate({})}>
              {t("removePicture")}
            </MenuItem>
          ) : null}
        </MenuSection>
        {/* Only the pack screen uses it, but anyone may pack on a shared station (SPEC-packing A2). */}
        <MenuSection
          title={t("boxPickerColumns")}
          selectionMode="single"
          selectedKeys={[String(preferences.boxPickerColumns)]}
          onSelectionChange={(keys) => {
            const boxPickerColumns = columns.find((n) => keys !== "all" && keys.has(String(n)));
            if (boxPickerColumns) save({ boxPickerColumns });
          }}
        >
          {columns.map((n) => (
            <MenuItem key={n} id={String(n)}>
              {t("columns", { count: n })}
            </MenuItem>
          ))}
        </MenuSection>
      </Menu>
      {/* Collapsing only means something where the sidebar is pinned open (desktop). */}
      <Button
        className="btn-ghost btn-sm hidden justify-start lg:inline-flex"
        onPress={() => save({ sidebarCollapsed: !preferences.sidebarCollapsed })}
      >
        {preferences.sidebarCollapsed ? t("expandSidebar") : t("collapseSidebar")}
      </Button>
      {stationName ? (
        <>
          {/* The lock screen, while this user's turn goes on until someone else unlocks. */}
          <Link href="/station" className="btn btn-ghost btn-sm justify-start">
            {t("switchUser")}
          </Link>
          <Button
            className="btn-ghost btn-sm justify-start"
            isPending={lock.isPending}
            onPress={() => lock.mutate()}
          >
            {t("lock")}
          </Button>
        </>
      ) : (
        <Button className="btn-ghost btn-sm justify-start" onPress={signOut}>
          {t("logOut")}
        </Button>
      )}
    </div>
  );
}
