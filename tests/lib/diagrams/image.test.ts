import { unzlibSync } from "fflate";
import { describe, expect, it } from "vitest";

import { exportFileName, PNG_MAX_PIXELS, PNG_SCALE, PngWriter, planTiles, pngScale } from "@/lib/diagrams/image";

/** The chunks of a PNG: type, data, and whether the CRC was present. */
function chunks(png: Uint8Array): { type: string; data: Uint8Array }[] {
    const view = new DataView(png.buffer, png.byteOffset, png.byteLength);
    const list: { type: string; data: Uint8Array }[] = [];
    for (let at = 8; at < png.length; ) {
        const length = view.getUint32(at);
        const type = new TextDecoder().decode(png.subarray(at + 4, at + 8));
        list.push({ type, data: png.subarray(at + 8, at + 8 + length) });
        at += 12 + length;
    }
    return list;
}

describe("PNG exports", () => {
    it("draw at 2x whatever the diagram's size", () => {
        expect(pngScale(800, 600)).toBe(PNG_SCALE);
        expect(pngScale(30_000, 1_500)).toBe(PNG_SCALE);
        expect(pngScale(1_500, 30_000)).toBe(PNG_SCALE);
    });

    it("draw smaller only past the pixel limit", () => {
        const scale = pngScale(20_000, 20_000);
        expect(scale).toBeLessThan(PNG_SCALE);
        expect(20_000 * scale * 20_000 * scale).toBeCloseTo(PNG_MAX_PIXELS);
    });

    it("are drawn in tiles that fit a canvas, covering every pixel once", () => {
        const { columns, strips } = planTiles(60_000, 3_000);
        expect(columns.every((c) => c.size <= 4096)).toBe(true);
        expect(strips.every((s) => s.size * 60_000 * 4 <= 64 * 1024 * 1024)).toBe(true);
        expect(columns.reduce((n, c) => n + c.size, 0)).toBe(60_000);
        expect(strips.reduce((n, s) => n + s.size, 0)).toBe(3_000);
        expect(columns[1]?.start).toBe(4096);

        const small = planTiles(1_600, 1_200);
        expect(small.columns).toEqual([{ start: 0, size: 1_600 }]);
        expect(small.strips).toEqual([{ start: 0, size: 1_200 }]);
    });

    it("write a valid RGBA PNG from rows", () => {
        const writer = new PngWriter(3, 2);
        const rows = new Uint8Array([
            ...[255, 0, 0, 255, 0, 255, 0, 255, 0, 0, 255, 255],
            ...[10, 20, 30, 255, 10, 20, 30, 255, 40, 50, 60, 128],
        ]);
        writer.addRows(rows.subarray(0, 12), 1);
        writer.addRows(rows.subarray(12), 1);
        const png = writer.finish();
        expect([...png.subarray(0, 8)]).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);

        const list = chunks(png);
        expect(list[0]?.type).toBe("IHDR");
        const header = new DataView(list[0]?.data.buffer ?? new ArrayBuffer(0), list[0]?.data.byteOffset);
        expect([header.getUint32(0), header.getUint32(4)]).toEqual([3, 2]);
        expect(list[list.length - 1]?.type).toBe("IEND");
        // 72 dpi at the default scale of 1.
        const phys = list.find((c) => c.type === "pHYs")?.data ?? new Uint8Array(0);
        expect(new DataView(phys.buffer, phys.byteOffset).getUint32(0)).toBe(2835);
        expect(phys[8]).toBe(1);

        // Undo the Sub filter and compare with the rows given.
        const idat = list.filter((c) => c.type === "IDAT").map((c) => [...c.data]);
        const raw = unzlibSync(new Uint8Array(idat.flat()));
        const decoded: number[] = [];
        for (let r = 0; r < 2; r++) {
            const line = raw.subarray(r * 13, (r + 1) * 13);
            expect(line[0]).toBe(1);
            const row: number[] = [];
            for (let i = 0; i < 12; i++)
                row.push(((line[i + 1] as number) + (i < 4 ? 0 : (row[i - 4] as number))) & 0xff);
            decoded.push(...row);
        }
        expect(decoded).toEqual([...rows]);
    });

    it("mark 2x images as 144 dpi", () => {
        const writer = new PngWriter(1, 1, PNG_SCALE);
        writer.addRows(new Uint8Array(4), 1);
        const phys = chunks(writer.finish()).find((c) => c.type === "pHYs")?.data ?? new Uint8Array(0);
        const view = new DataView(phys.buffer, phys.byteOffset);
        expect(Math.round(view.getUint32(0) * 0.0254)).toBe(144);
        expect(Math.round(view.getUint32(4) * 0.0254)).toBe(144);
    });

    it("refuse to finish with rows missing", () => {
        const writer = new PngWriter(1, 2);
        writer.addRows(new Uint8Array(4), 1);
        expect(() => writer.finish()).toThrow(/1 of 2 rows/);
    });

    it("name files after the diagram, without characters file systems refuse", () => {
        expect(exportFileName("Shop", "png")).toBe("Shop.png");
        expect(exportFileName('a/b:c*"d"', "svg")).toBe("a-b-c-d-.svg");
        expect(exportFileName("  ", "sql")).toBe("diagram.sql");
    });
});
