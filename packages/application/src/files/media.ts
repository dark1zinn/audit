/**
 * Pure helpers for uploaded files: how they are served and what they are called.
 */

const INLINE_MIMES: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/webp": true,
  "image/gif": true,
  "image/avif": true,
  "application/pdf": true,
}

/** Images and PDFs render in the browser; everything else downloads as an attachment. */
export const isInlineMime = (mime: string): boolean => INLINE_MIMES[mime] === true

/** Keeps only the last path segment, drops control characters and bounds the length. */
export const cleanFileName = (raw: string): string => {
  const base = raw.split(/[\\/]/).pop() ?? ""
  const cleaned = base
    // oxlint-disable-next-line no-control-regex -- stripping control characters is the point
    .replaceAll(/[\u0000-\u001f\u007f]/g, "")
    .trim()
    .slice(0, 255)
  return cleaned.length > 0 ? cleaned : "file"
}
