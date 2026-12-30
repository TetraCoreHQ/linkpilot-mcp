/**
 * Reading and checking an image before it is uploaded for a page.
 *
 * The API repeats every check here and has the last word. They are repeated
 * locally so that a file which is not an image never leaves this machine: the
 * path comes from a model, and a mistaken one could point at anything.
 */
import { readFile, stat } from "node:fs/promises";
import path from "node:path";

export const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

const TOO_LARGE = "The image is larger than 5 MB, which is the limit. Make it smaller and try again.";

function isSupportedImage(bytes: Buffer): boolean {
  const ascii = (start: number, end: number) => bytes.toString("latin1", start, end);
  return (
    bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
    bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff])) ||
    ascii(0, 6) === "GIF87a" ||
    ascii(0, 6) === "GIF89a" ||
    (ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP")
  );
}

function decodeBase64(input: string): Buffer {
  const text = input.replace(/^data:[^,]*;base64,/i, "").replace(/\s+/g, "");
  // Buffer.from skips characters it does not know, which would upload a
  // corrupt image instead of reporting the mistake.
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(text)) {
    throw new Error("data_base64 is not valid base64.");
  }
  return Buffer.from(text, "base64");
}

async function readImageFile(file: string): Promise<Buffer> {
  try {
    // Checked before reading, so a huge file or a device is never loaded.
    const info = await stat(file);
    if (!info.isFile()) throw new Error(`Not a file: ${file}`);
    if (info.size > MAX_IMAGE_BYTES) throw new Error(TOO_LARGE);
    return await readFile(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") {
      throw new Error(`No file at ${file}. Use an absolute path on the machine this server runs on.`);
    }
    throw err;
  }
}

export interface ImageInput {
  path?: string | undefined;
  data_base64?: string | undefined;
  filename?: string | undefined;
}

/** The request body for POST /pages/images, or an error that says what to fix. */
export async function loadImage(input: ImageInput): Promise<{ data: string; filename?: string }> {
  if ((input.path === undefined) === (input.data_base64 === undefined)) {
    throw new Error("Send exactly one of path or data_base64.");
  }
  const bytes =
    input.path !== undefined
      ? await readImageFile(input.path)
      : decodeBase64(input.data_base64 as string);

  if (bytes.length === 0) throw new Error("The image is empty.");
  if (bytes.length > MAX_IMAGE_BYTES) throw new Error(TOO_LARGE);
  if (!isSupportedImage(bytes)) {
    throw new Error(
      "This is not a PNG, JPEG, GIF or WebP image, so it was not uploaded. SVG and other " +
        "formats are not accepted. The type is read from the file's content, not its name.",
    );
  }

  const filename = input.filename ?? (input.path !== undefined ? path.basename(input.path) : undefined);
  return { data: bytes.toString("base64"), ...(filename !== undefined ? { filename } : {}) };
}
