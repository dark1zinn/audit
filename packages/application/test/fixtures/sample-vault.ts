/**
 * A generated Obsidian vault of 1,000 notes: nested folders, notes sharing a name in different
 * folders, aliases, tags, typed front matter, heading and block links, links by alias, by path and
 * as relative Markdown links, note embeds, image embeds and a PDF attachment. Every link in it
 * resolves inside the vault.
 */

export const SAMPLE_VAULT_NAME = "Sample Vault"
export const SAMPLE_NOTES = 1000
export const SAMPLE_ATTACHMENTS = 21

interface Note {
  readonly name: string
  readonly folder: string
}

const path = (note: Note) => `${note.folder}/${note.name}.md`

/** The relative path from `folder` to `target`, URL-encoded as a Markdown link writes it. */
const relative = (folder: string, target: string): string => {
  const from = folder.split("/")
  const to = target.split("/")
  let common = 0
  while (common < from.length && common < to.length - 1 && from[common] === to[common]) common++
  return [...from.slice(common).map(() => ".."), ...to.slice(common).map(encodeURIComponent)].join(
    "/",
  )
}

/** A 1×1 PNG with one distinct byte after its end, so each image is a file of its own. */
const PIXEL = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  ),
  (char) => char.charCodeAt(0),
)
const png = (seed: number) => new Uint8Array([...PIXEL, seed])

/** The vault's files, by path inside the zip (under its top folder). */
export const sampleVault = (): Record<string, string | Uint8Array> => {
  const notes: Note[] = []
  for (let i = 0; i < SAMPLE_NOTES - 10; i++) {
    const deep = i % 7 === 0 ? "/Deep" : ""
    notes.push({
      name: `Note ${i}`,
      folder: `Area ${i % 10}/Topic ${Math.floor(i / 10) % 5}${deep}`,
    })
  }
  for (let a = 0; a < 10; a++) notes.push({ name: "Index", folder: `Area ${a}` })
  const count = SAMPLE_NOTES - 10
  const files: Record<string, string | Uint8Array> = {}
  for (let i = 0; i < count; i++) {
    const note = notes[i]!
    const j = (i + 1) % count
    const k = (i * 7 + 3) % count
    const m = (i * 13 + 5) % count
    const n = (i * 17 + 11) % count
    const p = (i * 19 + 2) % count
    const r = (i * 23 + 1) % count
    const a2 = (i + 3) % 10
    files[path(note)] = [
      "---",
      "aliases:",
      `  - Alias ${i}`,
      "tags:",
      `  - gen/area-${i % 10}`,
      `priority: ${i % 5}`,
      `reviewed: ${i % 2 === 0}`,
      "---",
      `# Note ${i}`,
      "",
      `Intro for note ${i} #topic/t${Math.floor(i / 10) % 5} ^b${i}`,
      "",
      "## Details",
      "",
      `See [[Note ${j}]], [[Note ${k}#Details]], [[Note ${m}#^b${m}]], [[Alias ${n}|by alias]], ` +
        `[[Area ${a2}/Index]] and [the Markdown way](${relative(note.folder, path(notes[r]!))}).`,
      "",
      `![[Note ${p}#Details]]`,
      "",
      `![[img${i % 20}.png]]`,
      ...(i % 50 === 0 ? ["", "![[manual.pdf]]"] : []),
      "",
    ].join("\n")
  }
  for (let a = 0; a < 10; a++) {
    files[`Area ${a}/Index.md`] = [
      "# Index",
      "",
      ...[0, 1, 2, 3, 4].map((t) => {
        const target = notes[a + t * 10]!
        return `- [[${target.name}]] in [[${target.folder}/${target.name}|topic ${t}]]`
      }),
      "",
    ].join("\n")
  }
  for (let q = 0; q < 20; q++) files[`attachments/img${q}.png`] = png(q)
  files["files/manual.pdf"] = new TextEncoder().encode("%PDF-1.4\n% sample\n")
  return Object.fromEntries(
    Object.entries(files).map(([file, content]) => [`${SAMPLE_VAULT_NAME}/${file}`, content]),
  )
}
