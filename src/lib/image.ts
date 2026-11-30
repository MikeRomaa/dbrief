import { Zlib } from "fflate";

import monoFontUrl from "@/fonts/PaperMono-Variable.woff2?url";

/**
 * Canvas images, shared by diagrams and explain graphs: text measuring for box sizes, the SVG
 * document around an exported scene, and PNG rendering. Exports embed the canvas font, so they
 * render the same in other tools.
 */

let context: CanvasRenderingContext2D | null = null;
const widths = new Map<string, number>();

/** Text width in CSS pixels, from a canvas; cached per font and text. */
export function measureText(text: string, font: string): number {
    const key = `${font}\u0000${text}`;
    const known = widths.get(key);
    if (known !== undefined) return known;
    context ??= document.createElement("canvas").getContext("2d");
    if (!context) return text.length * 7;
    context.font = font;
    const width = context.measureText(text).width;
    widths.set(key, width);
    return width;
}

/** Forgets measured widths, after the canvas font finishes loading. */
export function resetMeasures() {
    widths.clear();
}

let fontData: Promise<string> | null = null;

/** The canvas font as a base64 data URL, loaded once. */
function monoFontDataUrl(): Promise<string> {
    fontData ??= fetch(monoFontUrl)
        .then((r) => r.blob())
        .then(
            (blob) =>
                new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result));
                    reader.onerror = () => reject(reader.error);
                    reader.readAsDataURL(blob);
                }),
        )
        .catch(() => "");
    return fontData;
}

export interface SvgBounds {
    x: number;
    y: number;
    width: number;
    height: number;
}

/**
 * A standalone SVG document showing `view` (canvas units) of `content`, the scene's markup, with
 * the font embedded. `pixels` is its drawn size; by default one pixel per canvas unit.
 */
export async function svgDocument(
    content: string,
    view: SvgBounds,
    background: string,
    title: string,
    pixels: { width: number; height: number } = view,
): Promise<string> {
    const font = await monoFontDataUrl();
    const face = font
        ? `<style>@font-face{font-family:"Paper Mono";src:url(${font}) format("woff2");font-weight:100 800;}</style>`
        : "";
    const escaped = title.replace(/&/g, "&amp;").replace(/</g, "&lt;");
    const { x, y, width, height } = view;
    return [
        `<svg xmlns="http://www.w3.org/2000/svg" width="${pixels.width}" height="${pixels.height}" viewBox="${x} ${y} ${width} ${height}">`,
        `<title>${escaped}</title>`,
        face,
        `<rect x="${x}" y="${y}" width="${width}" height="${height}" fill="${background}"/>`,
        content,
        "</svg>",
    ].join("");
}

// ---- PNG ----

/** PNG exports draw every diagram at this scale, so text is the same size however big the diagram is. */
export const PNG_SCALE = 2;

/** Most pixels a PNG may have (about 20,000 × 20,000); only bigger diagrams are drawn smaller. */
export const PNG_MAX_PIXELS = 400_000_000;

/** Largest canvas drawn at once, well inside every webview's canvas limits. */
const TILE = 4096;

/** Pixel memory for one strip of rows across the whole image. */
const STRIP_BYTES = 64 * 1024 * 1024;

/** The scale for a diagram of this size: 2x, unless that would pass the pixel limit. */
export function pngScale(width: number, height: number): number {
    const pixels = width * height * PNG_SCALE * PNG_SCALE;
    return pixels > PNG_MAX_PIXELS ? Math.sqrt(PNG_MAX_PIXELS / (width * height)) : PNG_SCALE;
}

export interface Span {
    start: number;
    size: number;
}

function spans(total: number, size: number): Span[] {
    const list: Span[] = [];
    for (let start = 0; start < total; start += size) list.push({ start, size: Math.min(size, total - start) });
    return list;
}

/**
 * How an image of `width` × `height` pixels is drawn: in strips of rows (as many as fit the strip
 * memory, at most one tile high), each drawn as tiles of at most one tile wide.
 */
export function planTiles(width: number, height: number): { columns: Span[]; strips: Span[] } {
    const stripHeight = Math.max(1, Math.min(TILE, Math.floor(STRIP_BYTES / (width * 4))));
    return { columns: spans(width, TILE), strips: spans(height, stripHeight) };
}

const CRC_TABLE = (() => {
    const table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
        let c = n;
        for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
        table[n] = c >>> 0;
    }
    return table;
})();

function crc32(bytes: Uint8Array, crc = 0xffffffff): number {
    let c = crc;
    for (let i = 0; i < bytes.length; i++) c = (CRC_TABLE[(c ^ (bytes[i] as number)) & 0xff] as number) ^ (c >>> 8);
    return c;
}

function pngChunk(type: string, data: Uint8Array): Uint8Array {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    const name = new TextEncoder().encode(type);
    out.set(name, 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, (crc32(data, crc32(name)) ^ 0xffffffff) >>> 0);
    return out;
}

/**
 * A PNG (8-bit RGBA) written as rows arrive, so the whole image never has to be in one canvas.
 * Rows use the Sub filter, which suits a diagram's flat colors.
 */
export class PngWriter {
    private readonly parts: Uint8Array[] = [];
    private readonly zlib: Zlib;
    private rows = 0;

    /** `scale` sets the image's resolution: 72 dpi at 1, 144 dpi at 2, so it prints at its CSS size. */
    constructor(
        readonly width: number,
        readonly height: number,
        scale = 1,
    ) {
        this.parts.push(new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]));
        const header = new Uint8Array(13);
        const view = new DataView(header.buffer);
        view.setUint32(0, width);
        view.setUint32(4, height);
        header.set([8, 6, 0, 0, 0], 8);
        this.parts.push(pngChunk("IHDR", header));
        const phys = new Uint8Array(9);
        const perMeter = Math.round((72 * scale) / 0.0254);
        new DataView(phys.buffer).setUint32(0, perMeter);
        new DataView(phys.buffer).setUint32(4, perMeter);
        phys[8] = 1;
        this.parts.push(pngChunk("pHYs", phys));
        this.zlib = new Zlib({ level: 6 });
        this.zlib.ondata = (data) => {
            if (data.length) this.parts.push(pngChunk("IDAT", data));
        };
    }

    /** Adds `count` rows of RGBA pixels, `width * 4` bytes each. */
    addRows(rgba: Uint8Array, count: number) {
        const stride = this.width * 4;
        const filtered = new Uint8Array(count * (stride + 1));
        for (let r = 0; r < count; r++) {
            const from = r * stride;
            const to = r * (stride + 1);
            filtered[to] = 1;
            for (let i = 0; i < stride; i++) {
                const left = i < 4 ? 0 : (rgba[from + i - 4] as number);
                filtered[to + 1 + i] = ((rgba[from + i] as number) - left) & 0xff;
            }
        }
        this.rows += count;
        this.zlib.push(filtered);
    }

    finish(): Uint8Array {
        if (this.rows !== this.height) throw new Error(`The image has ${this.rows} of ${this.height} rows.`);
        this.zlib.push(new Uint8Array(0), true);
        this.parts.push(pngChunk("IEND", new Uint8Array(0)));
        const out = new Uint8Array(this.parts.reduce((n, p) => n + p.length, 0));
        let at = 0;
        for (const p of this.parts) {
            out.set(p, at);
            at += p.length;
        }
        return out;
    }
}

/**
 * Draws `view` of the scene markup as a PNG at `pngScale`. Each tile is its own SVG document drawn
 * at its final size (not a scaled-up copy), so text stays sharp. Reports progress from 0 to 1.
 */
export async function renderPng(
    content: string,
    view: SvgBounds,
    background: string,
    title: string,
    onProgress: (done: number) => void = () => {},
): Promise<{ png: Uint8Array; scale: number }> {
    const scale = pngScale(view.width, view.height);
    const width = Math.ceil(view.width * scale);
    const height = Math.ceil(view.height * scale);
    const { columns, strips } = planTiles(width, height);
    const writer = new PngWriter(width, height, scale);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d", { willReadFrequently: true });
    if (!ctx) throw new Error("The image could not be drawn.");

    const total = columns.length * strips.length;
    let done = 0;
    for (const strip of strips) {
        const rows = new Uint8Array(width * strip.size * 4);
        for (const column of columns) {
            const part = {
                x: view.x + column.start / scale,
                y: view.y + strip.start / scale,
                width: column.size / scale,
                height: strip.size / scale,
            };
            const svg = await svgDocument(content, part, background, title, {
                width: column.size,
                height: strip.size,
            });
            const image = new Image();
            image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
            await image.decode();
            canvas.width = column.size;
            canvas.height = strip.size;
            ctx.clearRect(0, 0, column.size, strip.size);
            ctx.drawImage(image, 0, 0, column.size, strip.size);
            const pixels = ctx.getImageData(0, 0, column.size, strip.size).data;
            for (let r = 0; r < strip.size; r++) {
                rows.set(
                    pixels.subarray(r * column.size * 4, (r + 1) * column.size * 4),
                    (r * width + column.start) * 4,
                );
            }
            done += 1;
            onProgress(done / total);
        }
        writer.addRows(rows, strip.size);
    }
    return { png: writer.finish(), scale };
}

/** Bytes as a base64 data URL, for sending a PNG to the backend. */
export function pngDataUrl(png: Uint8Array): Promise<string> {
    return new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(new Blob([png as BlobPart], { type: "image/png" }));
    });
}

/** File names without characters the file systems refuse. */
export function exportFileName(name: string, extension: string, fallback = "diagram"): string {
    const base = name.replace(/[\\/:*?"<>|]+/g, "-").trim() || fallback;
    return `${base}.${extension}`;
}
