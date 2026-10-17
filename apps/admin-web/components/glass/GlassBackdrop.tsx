/**
 * Fixed, blurred colour blobs behind the whole app. Liquid glass only reads when
 * there is something vivid behind it to refract; over a flat background it is
 * indistinguishable from a flat card. Purely decorative, hence aria-hidden and
 * pointer-events: none (see `.glass-backdrop` in globals.css).
 */
export function GlassBackdrop() {
  return (
    <div className="glass-backdrop" aria-hidden="true">
      <div className="glass-blob glass-blob-1" />
      <div className="glass-blob glass-blob-2" />
      <div className="glass-blob glass-blob-3" />
    </div>
  );
}
