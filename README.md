# ComfyUI Image Converter

[![License: GPL v3](https://img.shields.io/badge/License-GPLv3-blue.svg)](./LICENSE)

A local, browser-based batch image converter tailored for **ComfyUI** and **Automatic1111** AI-generated images. Convert large folders of PNG, JPEG, WebP, and AVIF files to compact **AVIF**, **JPEG**, or **PNG** while preserving workflows, prompts, generation parameters, timestamps, and folder structures — **100% client-side with zero uploads**.

**Repository:** <https://github.com/poweredjj/ComfyUI-image-converter>

---

## Features & Usage

1. **Add Images or Folders** — Drag and drop files or multi-level folders anywhere onto the window, or use **Add Files** / **Add Folder** (preserving relative directory structure on export).
2. **Inspect & Compare** — Preview original vs. converted quality side-by-side (`Vertical`, `Horizontal`, or `Single` view) and inspect embedded `workflow`, `prompt`, and Automatic1111 `parameters` metadata.
3. **Sidecar Metadata Enrichment** — Automatically pairs `.txt` / `.info` metadata files with matching images when embedded chunks are missing.
4. **Hardware & Multi-Thread Encoding** — Supports GPU acceleration (WebGL2 scaling + WebCodecs hardware AV1 where available) and multi-threaded CPU WebAssembly encoders (`libaom`, `MozJPEG`, `UPNG`).
5. **Convert & Export ZIP** — Batch convert and download as a fast, uncompressed (`STORE`) `.zip` archive retaining original folder paths, with optional passthrough copying for unsupported file formats.
6. **Privacy & Automatic Cache Cleanup** — Everything runs locally inside your browser. Temporary converted blobs, thumbnails, and idle Web Worker WASM buffers can be inspected and cleared anytime in the **Cache** panel and automatically expire after **24 hours**.

---

## ComfyUI Compatibility & Mechanisms Used

This project implements metadata parsing, injection, and compatibility mechanisms aligned with **ComfyUI** (<https://github.com/Comfy-Org/ComfyUI>) and **ComfyUI Frontend** (<https://github.com/Comfy-Org/ComfyUI_frontend>):

- **PNG Metadata Chunks (`tEXt` / `iTXt`):** Reads and writes native `workflow`, `prompt`, `parameters`, `Creation Time`, `tIME`, `pHYs`, and custom text chunks 1:1.
- **AVIF ISOBMFF `Exif` Container:** Embeds `Prompt:` (`IFD0 0x010f`) and `Workflow:` (`IFD0 0x0110`) in the exact tag layout expected by `ComfyUI_frontend`'s AVIF metadata extractor, alongside Automatic1111 `parameters` in `ExifIFD.UserComment` (`0x9286`) and `IFD0.ImageDescription` (`0x010e`).
- **Automatic1111-to-ComfyUI AVIF Workflow Bridge:** When converting A1111-only images (with `parameters` text and no ComfyUI `workflow` JSON) into AVIF, the converter generates a compatible ComfyUI graph (`CheckpointLoaderSimple`, `CLIPSetLastLayer`, `CLIPTextEncode`, `EmptyLatentImage`, `KSampler`, `VAEDecode`, `SaveImage`) matching ComfyUI's `importA1111` loader behavior while keeping the original A1111 `parameters` intact.
- **JPEG EXIF Notice:** ComfyUI itself does not parse workflows when dropping JPEG files; the app warns about this in the UI while still preserving metadata in JPEG `APP1` EXIF tags (within JPEG's 64 KB segment limit) for external viewers.
- **Post-Encode 1:1 Verification:** Every converted file is parsed back immediately after encoding to confirm that dimensions, workflow JSON, prompt JSON, and A1111 parameters survived intact.

---

## Running Locally

```bash
npm install
npm run dev
```

Build for production or type-check:

```bash
npm run build
npm run lint
```

---

## Credits & Acknowledgements

- **ComfyUI & ComfyUI Frontend:** <https://github.com/Comfy-Org/ComfyUI> · <https://github.com/Comfy-Org/ComfyUI_frontend> · <https://www.comfy.org>
- **Codecs & Libraries:** `@jsquash/avif` (libaom), `@jsquash/jpeg` (MozJPEG), `upng-js`, `pako`, `jszip`, React, Tailwind CSS, and Lucide Icons.

---

## License

This project is open source and licensed under the **GNU General Public License v3.0 (GPL-3.0)** — see the [`LICENSE`](./LICENSE) file for the full license text.
