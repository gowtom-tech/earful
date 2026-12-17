import type { AcceptedFile, FileSanitizer, SanitizeContext } from "@earful-dev/core";
import sharp from "sharp";

/** Output quality for the lossy formats. */
export interface SharpReencoderOptions {
  /** JPEG quality, 1-100. Default 90. */
  jpegQuality?: number;
  /** Lossy WebP quality, 1-100. Default 90. Lossless WebP stays lossless. */
  webpQuality?: number;
}

/** Whether a WebP holds a lossless (VP8L) picture. */
function isLosslessWebp(bytes: Uint8Array): boolean {
  let pos = 12;
  while (pos + 8 <= bytes.length) {
    const type = String.fromCharCode(...bytes.subarray(pos, pos + 4));
    if (type === "VP8L") return true;
    if (type === "VP8 ") return false;
    const size = (bytes[pos + 4] ?? 0) | ((bytes[pos + 5] ?? 0) << 8) | ((bytes[pos + 6] ?? 0) << 16) | ((bytes[pos + 7] ?? 0) << 24);
    pos += 8 + (size >>> 0) + (size & 1);
  }
  return false;
}

/**
 * Decodes each picture and encodes it again in the same format, so only the picture survives:
 * whatever hides in pixel data the structural sanitizer cannot see (crafted Huffman tables, odd
 * chunks a decoder bug would trip over) is not passed on to the people who open it. JPEG
 * orientation is applied to the pixels. Animated GIF and WebP stay animated; an animated PNG
 * becomes its first frame (libvips reads only that). Videos pass through unchanged.
 *
 * Decoding moves the decoder risk onto your server: keep sharp (and the libvips it bundles)
 * updated. Earful has already checked the declared dimensions against the limits, and sharp is
 * told the same pixel limit, before anything decodes.
 *
 * @experimental
 */
export class SharpReencoder implements FileSanitizer {
  readonly name = "sharp";
  readonly #jpegQuality: number;
  readonly #webpQuality: number;

  constructor(options: SharpReencoderOptions = {}) {
    this.#jpegQuality = options.jpegQuality ?? 90;
    this.#webpQuality = options.webpQuality ?? 90;
  }

  async sanitize(file: AcceptedFile, { limits }: SanitizeContext): Promise<AcceptedFile> {
    if (file.kind === "mp4" || file.kind === "webm") return file;
    const animated = file.kind === "gif" || file.kind === "webp";
    let image = sharp(file.bytes, { limitInputPixels: limits.maxPixels, failOn: "error", animated });
    let output: Buffer;
    switch (file.kind) {
      case "png":
        output = await image.png().toBuffer();
        break;
      case "jpeg":
        image = image.rotate(); // apply the EXIF orientation, which the output no longer carries
        output = await image.jpeg({ quality: this.#jpegQuality }).toBuffer();
        break;
      case "gif":
        output = await image.gif().toBuffer();
        break;
      case "webp":
        output = await (isLosslessWebp(file.bytes)
          ? image.webp({ lossless: true })
          : image.webp({ quality: this.#webpQuality })
        ).toBuffer();
        break;
    }
    return { ...file, bytes: new Uint8Array(output.buffer, output.byteOffset, output.byteLength) };
  }
}
