// Which files the portal accepts, and a check of the file's first bytes so a
// renamed file cannot slip past the extension check (plan R10). Same in every
// environment, so this is code, not a Worker variable.

export const MAX_FILE_BYTES = 1024 * 1024 * 1024; // 1 GB; 250 MB fallback decided after the phone test

type Kind = 'pdf' | 'zip' | 'png' | 'jpg' | 'text' | 'mp4' | 'mp3';

const TYPES: Record<string, { mime: string; kind: Kind }> = {
  pdf: { mime: 'application/pdf', kind: 'pdf' },
  docx: { mime: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document', kind: 'zip' },
  xlsx: { mime: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', kind: 'zip' },
  pptx: { mime: 'application/vnd.openxmlformats-officedocument.presentationml.presentation', kind: 'zip' },
  png: { mime: 'image/png', kind: 'png' },
  jpg: { mime: 'image/jpeg', kind: 'jpg' },
  jpeg: { mime: 'image/jpeg', kind: 'jpg' },
  txt: { mime: 'text/plain', kind: 'text' },
  csv: { mime: 'text/csv', kind: 'text' },
  mp4: { mime: 'video/mp4', kind: 'mp4' },
  mp3: { mime: 'audio/mpeg', kind: 'mp3' },
};

export const ACCEPTED_EXTENSIONS = Object.keys(TYPES);

export function extensionOf(name: string): string {
  const m = /\.([A-Za-z0-9]{1,5})$/.exec(name.trim());
  return m ? m[1]!.toLowerCase() : '';
}

/** The content type the portal stores for this file name, or null if the type is not accepted. */
export function contentTypeFor(name: string): string | null {
  return TYPES[extensionOf(name)]?.mime ?? null;
}

const startsWith = (b: Uint8Array, sig: number[], at = 0) => sig.every((v, i) => b[at + i] === v);

/** Does the start of the file match what its name says? */
export function matchesName(name: string, head: Uint8Array): boolean {
  const t = TYPES[extensionOf(name)];
  if (!t || head.length === 0) return false;
  switch (t.kind) {
    case 'pdf':
      return startsWith(head, [0x25, 0x50, 0x44, 0x46]);
    case 'zip':
      return startsWith(head, [0x50, 0x4b, 0x03, 0x04]);
    case 'png':
      return startsWith(head, [0x89, 0x50, 0x4e, 0x47]);
    case 'jpg':
      return startsWith(head, [0xff, 0xd8, 0xff]);
    case 'mp4':
      return startsWith(head, [0x66, 0x74, 0x79, 0x70], 4);
    case 'mp3':
      return startsWith(head, [0x49, 0x44, 0x33]) || (head[0] === 0xff && ((head[1] ?? 0) & 0xe0) === 0xe0);
    case 'text':
      return !head.includes(0);
  }
}

/** A safe display name: no path, no control characters. */
export function cleanName(name: string): string {
  return name.replace(/[\u0000-\u001f\u007f/\\]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 200);
}
