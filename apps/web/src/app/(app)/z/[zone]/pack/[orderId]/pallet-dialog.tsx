"use client";

import { useTranslations } from "next-intl";
import { useState } from "react";
import { Form } from "react-aria-components";
import { Dialog } from "@/components/ui/dialog";
import { Button, NumberField } from "@/components/ui/fields";

// A pallet's size and weight (SPEC-zones "Pallets"): typed by the packer every time, with no box
// list, presets or scale. Adding asks all four; resizing an existing pallet asks only the size,
// since its weight has its own field on the card.

export type PalletSize = { lengthIn: number; widthIn: number; heightIn: number };
export type NewPallet = PalletSize & { weightOz: number };

const OZ_PER_LB = 16;
const round2 = (n: number) => Math.round(n * 100) / 100;

export function PalletDialog({
  title,
  initial,
  isPending,
  onClose,
  ...mode
}: {
  title: string;
  initial?: PalletSize | null;
  isPending: boolean;
  onClose: () => void;
} & (
  | { kind: "add"; onSave: (pallet: NewPallet) => void }
  | { kind: "resize"; onSave: (size: PalletSize) => void }
)) {
  const t = useTranslations();
  const [size, setSize] = useState<PalletSize>(initial ?? { lengthIn: 0, widthIn: 0, heightIn: 0 });
  const [weightLb, setWeightLb] = useState(0);
  const set = (key: keyof PalletSize) => (value: number) =>
    setSize((s) => ({ ...s, [key]: Number.isNaN(value) ? 0 : value }));
  const dimension = (key: keyof PalletSize, label: string) => (
    <NumberField
      label={label}
      minValue={0.01}
      maxValue={999}
      step={0.01}
      isRequired
      value={size[key] || Number.NaN}
      onChange={set(key)}
    />
  );

  return (
    <Dialog title={title} isOpen onOpenChange={(open) => !open && onClose()}>
      {(close) => (
        <Form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            if (mode.kind === "add") {
              mode.onSave({ ...size, weightOz: round2(weightLb * OZ_PER_LB) });
            } else mode.onSave(size);
          }}
        >
          <p className="text-sm">{t("pack.palletHint")}</p>
          <div className="grid grid-cols-3 gap-2">
            {dimension("lengthIn", t("pack.length"))}
            {dimension("widthIn", t("pack.width"))}
            {dimension("heightIn", t("pack.height"))}
          </div>
          {mode.kind === "add" && (
            <NumberField
              label={t("pack.palletWeight")}
              minValue={0.01}
              maxValue={4000}
              step={0.01}
              isRequired
              value={weightLb || Number.NaN}
              onChange={(value) => setWeightLb(Number.isNaN(value) ? 0 : value)}
            />
          )}
          <div className="modal-action">
            <Button className="btn-ghost" onPress={close}>
              {t("order.back")}
            </Button>
            <Button type="submit" className="btn-primary" isPending={isPending}>
              {t(mode.kind === "add" ? "pack.addPallet" : "pack.saveSize")}
            </Button>
          </div>
        </Form>
      )}
    </Dialog>
  );
}
