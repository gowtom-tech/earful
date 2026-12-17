# @earful-dev/sharp

**Experimental.** Re-encodes each picture attachment with [sharp](https://sharp.pixelplumbing.com/)
(libvips) in its own format, so only the picture survives: metadata, odd chunks and anything a
crafted file hides in its pixel data are not passed on to the people who open it. It runs after
Earful's built-in structural sanitizer, which has already cut trailing data, removed EXIF/GPS and
checked the declared dimensions.

```sh
npm install @earful-dev/sharp sharp
```

```ts
import { createFeedbackHandler } from "@earful-dev/core";
import { SharpReencoder } from "@earful-dev/sharp";

export const POST = createFeedbackHandler({ store, attachments: { sanitizers: [new SharpReencoder()] } });
```

- PNG, JPEG, GIF and WebP come out in the same format. JPEG orientation is applied to the pixels.
- Animated GIF and WebP stay animated. An animated PNG becomes its first frame (libvips reads only that).
- Lossy formats are encoded at quality 90 (`jpegQuality`, `webpQuality`); lossless WebP stays lossless.
- Videos pass through unchanged.
- A picture that does not decode is withheld: the report is kept, and the notification says so.

**Decoding moves the decoder risk onto your server.** Keep `sharp` updated (it bundles libvips and
the image libraries). Earful checks the declared dimensions against `maxDimension` and `maxPixels`
before decoding, and passes `maxPixels` to sharp as `limitInputPixels`.

Works with `sharp` >= 0.34; tested with 0.35. For Docker images, install with the target platform
(`npm install --os=linux --cpu=x64 sharp`). See [docs/attachment-security.md](https://github.com/gowtom-tech/earful/blob/main/docs/attachment-security.md).

See [CHANGELOG](https://github.com/gowtom-tech/earful/blob/main/packages/sharp/CHANGELOG.md).
