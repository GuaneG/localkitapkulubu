import sharp from "sharp";
import { HttpError, maxCoverInputBytes, maxCoverOutputBytes, type CoverContentType } from "./contracts";

const maxPixels = 20_000_000;
const maxEdge = 1600;
const inputFormats = { "image/jpeg": "jpeg", "image/png": "png", "image/webp": "webp" } as const;

function matchesSignature(bytes: Buffer, contentType: CoverContentType) {
  switch (contentType) {
    case "image/jpeg": return bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
    case "image/png": return bytes.subarray(0, 8).toString("hex") === "89504e470d0a1a0a";
    case "image/webp": return bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP";
  }
}

export async function normalizeCover(input: Buffer, contentType: CoverContentType): Promise<Buffer> {
  if (input.byteLength > maxCoverInputBytes) throw new HttpError(413, "Kapak en fazla 10 MB olabilir.");
  if (!matchesSignature(input, contentType)) throw new HttpError(422, "Dosya içeriği seçilen görsel biçimiyle uyuşmuyor.");
  const image = sharp(input, { limitInputPixels: maxPixels, failOn: "warning" });
  let output: Buffer;
  try {
    const { format, width, height } = await image.metadata();
    if (format !== inputFormats[contentType] || !width || !height || width * height > maxPixels) {
      throw new Error("Invalid cover dimensions or format");
    }
    output = await image.autoOrient().resize({ width: maxEdge, height: maxEdge, fit: "inside", withoutEnlargement: true })
      .webp({ quality: 82 }).timeout({ seconds: 12 }).toBuffer();
  } catch {
    throw new HttpError(422, "Kapak okunamadı veya 20 megapiksel sınırını aşıyor. Başka bir görsel seçin.");
  }
  if (output.byteLength > maxCoverOutputBytes) throw new HttpError(422, "Kapak web için küçültülemedi. Daha küçük bir görsel seçin.");
  return output;
}
