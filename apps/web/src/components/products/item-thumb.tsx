/** A product's image, or a blank tile when it has none. The pack screen and the order page share it. */
export function ItemThumb({ url, className }: { url: string | null; className: string }) {
  return url ? (
    // Store images come from the shop's own domain; next/image would need it configured.
    // biome-ignore lint/performance/noImgElement: see above
    <img src={url} alt="" className={`${className} shrink-0 rounded-field object-cover`} />
  ) : (
    <div className={`${className} shrink-0 rounded-field bg-base-200`} aria-hidden="true" />
  );
}
