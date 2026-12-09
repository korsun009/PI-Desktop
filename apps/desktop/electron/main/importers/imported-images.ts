import { readFile, realpath, stat } from "node:fs/promises";
import { basename, extname, isAbsolute, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { MAX_INLINE_IMAGE_BYTES, probeImageDimensions, type MessageAttachment } from "@pi-desktop/shared";
import { ensureAttachmentBlob } from "../prompt-attachments";
import type { ImportedSession } from "./types";

type SourceImage = { dataUrl?: string; path?: string };
const imageMime = {
  ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp",
} as const;

function inside(root: string, target: string): boolean {
  const part = relative(root, target);
  return Boolean(part) && part !== ".." && !part.startsWith(`..${sep}`) && !isAbsolute(part);
}

async function readImage(source: SourceImage, projectPath: string | null, codexRoot?: string) {
  if (source.dataUrl) {
    const comma = source.dataUrl.indexOf(",");
    if (comma < 0 || source.dataUrl.length - comma > Math.ceil(MAX_INLINE_IMAGE_BYTES * 4 / 3) + 5) return null;
    const type = /^data:(image\/(?:png|jpeg|gif|webp));base64$/i.exec(source.dataUrl.slice(0, comma))?.[1];
    if (!type) return null;
    const mimeType = type.toLowerCase();
    const bytes = Buffer.from(source.dataUrl.slice(comma + 1), "base64");
    return { bytes, mimeType, name: `image.${mimeType.split("/")[1]}` };
  }
  if (!source.path || !isAbsolute(source.path) || source.path.startsWith("\\\\")) return null;
  const path = await realpath(source.path);
  const knownClipboard = /^codex-clipboard-[\da-f-]{36}\.(png|jpe?g|gif|webp)$/i.test(basename(path));
  const workspace = projectPath && await realpath(projectPath).catch(() => null);
  const generated = codexRoot && await realpath(codexRoot).then((root) => join(root, "generated_images"), () => null);
  const trusted = (workspace && inside(workspace, path)) ||
    (generated && inside(generated, path)) ||
    (knownClipboard && inside(await realpath(tmpdir()), path));
  if (!trusted) return null;
  const mimeType = imageMime[extname(path).toLowerCase() as keyof typeof imageMime];
  if (!mimeType) return null;
  const info = await stat(path);
  if (!info.isFile() || info.size === 0 || info.size > MAX_INLINE_IMAGE_BYTES) return null;
  return { bytes: await readFile(path), mimeType, name: basename(path) };
}

export async function materializeImportedImages(dataDir: string, session: ImportedSession, codexRoot?: string): Promise<number> {
  let missing = 0;
  for (const original of session.messages) {
    const message = original as typeof original & {
      sourceImages?: SourceImage[];
      attachments?: MessageAttachment[];
    };
    const images = message.sourceImages;
    delete message.sourceImages;
    if (!images?.length) continue;
    const attachments = [...(message.attachments ?? [])];
    const stored = new Set(attachments.map(({ ref }) => ref));
    for (const source of images) {
      try {
        const image = await readImage(source, session.session.projectPath, codexRoot);
        if (!image?.bytes.length || image.bytes.length > MAX_INLINE_IMAGE_BYTES || !probeImageDimensions(image.bytes)) {
          missing++;
          continue;
        }
        const ref = ensureAttachmentBlob(dataDir, image.bytes);
        if (stored.has(ref)) continue;
        stored.add(ref);
        attachments.push({
          kind: "image", name: image.name, ref,
          mimeType: image.mimeType, size: image.bytes.length,
        });
      } catch {
        missing++;
      }
    }
    if (attachments.length) message.attachments = attachments;
  }
  return missing;
}
