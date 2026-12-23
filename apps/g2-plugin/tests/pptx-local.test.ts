import { deflateRawSync } from "node:zlib";
import { afterEach, describe, expect, it, vi } from "vitest";
import { extractPptxText } from "../src/pptx-local";

const P = "http://schemas.openxmlformats.org/presentationml/2006/main";
const A = "http://schemas.openxmlformats.org/drawingml/2006/main";
const R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships";
const PKG = "http://schemas.openxmlformats.org/package/2006/relationships";
const PRES = "ppt/presentation.xml", RELS = "ppt/_rels/presentation.xml.rels";
const BAD = "This PPTX is damaged or uses an unsupported format.";
const LIMIT = "This PPTX exceeds the on-device import limits.";
const MiB = 1024 * 1024;

type Member = { name: string; text: string; deflate?: boolean; descriptor?: boolean; declaredSize?: number };
function zip(...members: Member[]): Uint8Array {
  const locals: Buffer[] = [], central: Buffer[] = [];
  let offset = 0;
  for (const member of members) {
    const name = Buffer.from(member.name), raw = Buffer.from(member.text);
    const payload = member.deflate ? deflateRawSync(raw) : raw;
    let crc = -1;
    for (const byte of raw) {
      crc ^= byte;
      for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
    }
    crc = (crc ^ -1) >>> 0;
    const length = member.declaredSize ?? raw.length;
    const pair = [[Buffer.alloc(30), 4], [Buffer.alloc(46), 6]] as const;
    for (const [header, versionAt] of pair) {
      header.writeUInt16LE(20, versionAt);
      header.writeUInt16LE(member.descriptor ? 8 : 0, versionAt + 2);
      header.writeUInt16LE(member.deflate ? 8 : 0, versionAt + 4);
      if (versionAt === 6 || !member.descriptor) {
        header.writeUInt32LE(crc, versionAt + 10);
        header.writeUInt32LE(payload.length, versionAt + 14);
        header.writeUInt32LE(length, versionAt + 18);
      }
      header.writeUInt16LE(name.length, versionAt + 22);
    }
    const local = pair[0][0], record = pair[1][0];
    local.writeUInt32LE(0x04034b50);
    record.writeUInt32LE(0x02014b50);
    record.writeUInt32LE(offset, 42);
    locals.push(local, name, payload);
    if (member.descriptor) {
      const descriptor = Buffer.alloc(16);
      [0x08074b50, crc, payload.length, length].forEach((value, i) => descriptor.writeUInt32LE(value, i * 4));
      locals.push(descriptor);
      offset += descriptor.length;
    }
    central.push(record, name);
    offset += local.length + name.length + payload.length;
  }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(members.length, 8);
  end.writeUInt16LE(members.length, 10);
  end.writeUInt32LE(central.reduce((sum, record) => sum + record.length, 0), 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, ...central, end]);
}

// Node has no DOMParser. Stub only the XML-to-DOM handoff; the ZIP bytes and DEFLATE are real.
class StubElement {
  firstElementChild: StubElement | null;
  nextElementSibling: StubElement | null = null;
  constructor(readonly namespaceURI: string, readonly localName: string, readonly attrs: Record<string, string>,
    children: StubElement[], readonly textContent: string) {
    this.firstElementChild = children[0] ?? null;
    children.forEach((child, index) => { child.nextElementSibling = children[index + 1] ?? null; });
  }
  getAttribute(name: string) { return this.attrs[name] ?? null; }
  getAttributeNS(ns: string, name: string) { return this.getAttribute(`${ns}|${name}`); }
  hasAttribute(name: string) { return this.getAttribute(name) !== null; }
}
const el = (ns: string, name: string, children: StubElement[] = [], attrs: Record<string, string> = {}, text = "") =>
  new StubElement(ns, name, attrs, children, text);
const docStub = (roots: [string, StubElement][]) => {
  const lookup = new Map(roots);
  const parse = vi.fn((xml: string) => {
    const documentElement = lookup.get(xml);
    if (!documentElement) throw new Error("Untrusted diagnostic: " + xml);
    return { documentElement, doctype: null, getElementsByTagNameNS: () => [] };
  });
  vi.stubGlobal("DOMParser", class { parseFromString = parse; });
  return parse;
};
const presentation = (...ids: string[]) => el(P, "presentation", [
  el(P, "sldIdLst", ids.map(id => el(P, "sldId", [], { [`${R}|id`]: id }))),
  el(P, "sldSz", [], { cx: "1000", cy: "1000" }),
]);
const rel = (id: string, target: string, attrs: Record<string, string> = {}) =>
  el(PKG, "Relationship", [], { Id: id, Type: R + "/slide", Target: target, ...attrs });
const rels = (...items: StubElement[]) => el(PKG, "Relationships", items);
const run = (s: string) => el(A, "r", [el(A, "t", [], {}, s)]);
const body = (ns: string, ...runs: StubElement[]) => el(ns, "txBody", [el(A, "p", runs)]);
const shape = (text: StubElement, hidden = false, x?: number) => el(P, "sp", [
  el(P, "nvSpPr", [el(P, "cNvPr", [], hidden ? { hidden: "true" } : {})]),
  el(P, "spPr", x === undefined ? [] : [el(A, "xfrm", [
    el(A, "off", [], { x: String(x), y: "0" }), el(A, "ext", [], { cx: "200", cy: "100" }),
  ])]), text,
]);
const slide = (items: StubElement[], hidden = false) =>
  el(P, "sld", [el(P, "cSld", [el(P, "spTree", items)])], hidden ? { show: "0" } : {});
const pXml = "<p:presentation/>", rXml = "<Relationships/>";

function oneSlide(text: string, extra: Partial<Member> = {}) {
  docStub([[pXml, presentation("r1")], [rXml, rels(rel("r1", "slides/s.xml"))], [text, slide([])]]);
  return zip({ name: PRES, text: pXml }, { name: RELS, text: rXml },
    { name: "ppt/slides/s.xml", text, ...extra });
}

afterEach(() => vi.unstubAllGlobals());

describe("local PPTX import", () => {
  it("uses relationships for order, preserves numbering, and reads only visible runs and tables", async () => {
    const title = body(P, run("슬라이"), run("드"), el(A, "br"), run("Title"), el(A, "fld", [el(A, "t", [], {}, "field")]));
    const table = el(P, "graphicFrame", [el(A, "graphic", [el(A, "graphicData", [
      el(A, "tbl", [el(A, "tr", [el(A, "tc", [body(A, run("A"))]), el(A, "tc", [body(A, run("B"))])])]),
    ], { uri: "http://schemas.openxmlformats.org/drawingml/2006/table" })])]);
    const hiddenGroup = el(P, "grpSp", [el(P, "nvGrpSpPr", [el(P, "cNvPr", [], { hidden: "1" })]),
      shape(body(P, run("hidden group child")))]);
    const parse = docStub([
      [pXml, presentation("r3", "r1", "r2")], [rXml, rels(rel("r1", "slides/slide1.xml"),
        rel("r2", "/ppt/slides/slide2.xml"), rel("r3", "slides/./slide3.xml"),
        rel("external", "https://example.invalid", { Type: R + "/hyperlink", TargetMode: "External" }))],
      ["first", slide([shape(title), table, hiddenGroup, shape(body(P, run("hidden")), true),
        shape(body(P, run("off-screen")), false, 1100), shape(body(P, run("partly visible")), false, 950),
        el(P, "extLst", [shape(body(P, run("extension")))])])],
      ["hidden", slide([shape(body(P, run("hidden slide")))], true)], ["blank", slide([])],
    ]);
    const packed = zip({ name: "ppt/slides/slide1.xml", text: "hidden" },
      { name: "ppt/slides/slide2.xml", text: "blank" }, { name: PRES, text: pXml },
      { name: "ppt/slides/slide3.xml", text: "first", deflate: true, descriptor: true },
      { name: "ppt/notesSlides/notesSlide1.xml", text: "notes" }, { name: "ppt/comments/comment1.xml", text: "comments" },
      { name: RELS, text: rXml, deflate: true });
    // An offset-backed view behaves like a file picker buffer slice.
    const buffer = new Uint8Array(packed.length + 4);
    buffer.set(packed, 3);
    await expect(extractPptxText(buffer.subarray(3, 3 + packed.length))).resolves.toEqual({
      pages: [{ page: 1, text: "슬라이드\nTitle\nA\tB\npartly visible" }, { page: 3, text: "" }], pageCount: 3,
    });
    expect(parse.mock.calls.map(([xml]) => xml)).toEqual([pXml, rXml, "first", "hidden", "blank"]);
  });

  it.each([
    ["https://example.invalid/slide.xml", { TargetMode: "External" }],
    ["https://example.invalid/slide.xml", {}], ["../../escape.xml", {}], ["slides/s.xml", { Type: R + "/notesSlide" }],
  ])("rejects a referenced non-slide or unsafe target %s", async (target, attrs) => {
    const parse = docStub([[pXml, presentation("r1")], [rXml, rels(rel("r1", target, attrs))]]);
    await expect(extractPptxText(zip({ name: PRES, text: pXml }, { name: RELS, text: rXml }))).rejects.toThrow(BAD);
    expect(parse).toHaveBeenCalledTimes(2);
  });

  it.each(["<!DOCTYPE p [<!ENTITY demo 'not allowed'>]><p/>", "<?xml-stylesheet href='ignored'?><p/>", "<p/>\0"])(
    "rejects prohibited XML before parsing", async text => {
      const parse = docStub([]);
      await expect(extractPptxText(zip({ name: PRES, text }))).rejects.toThrow(BAD);
      expect(parse).not.toHaveBeenCalled();
    },
  );

  it("does not expose parser or cancellation details", async () => {
    docStub([]);
    await expect(extractPptxText(zip({ name: PRES, text: "private marker" }))).rejects.toThrow(/^This PPTX is damaged or uses an unsupported format\.$/u);
    const controller = new AbortController();
    const task = extractPptxText(zip({ name: PRES, text: "private marker", deflate: true }), controller.signal);
    controller.abort(new Error("private marker"));
    await expect(task).rejects.toMatchObject({ name: "AbortError", message: "Cancelled." });
    await expect(extractPptxText(new Uint8Array(), controller.signal)).rejects.toMatchObject({ name: "AbortError" });
  });

  it("checks directory spans, local header agreement, duplicate members, and CRC", async () => {
    const base = zip({ name: PRES, text: pXml });
    const change = (fn: (view: DataView) => void) => {
      const bytes = Uint8Array.from(base);
      fn(new DataView(bytes.buffer));
      return bytes;
    };
    const badArchives = [base.subarray(0, base.length - 1), zip({ name: PRES, text: pXml }, { name: PRES, text: pXml }),
      change(view => view.setUint32(base.length - 6, 0xffffffff, true)),
      change(view => view.setUint16(26, 0, true)), change(view => view.setUint8(30 + PRES.length, 0))];
    const parse = docStub([]);
    for (const bytes of badArchives) await expect(extractPptxText(bytes)).rejects.toThrow(BAD);
    expect(parse).not.toHaveBeenCalled();
  });

  it("enforces maximum archive, part, aggregate extraction and source slide counts", async () => {
    await expect(extractPptxText(new Uint8Array(20 * MiB + 1))).rejects.toThrow(LIMIT);
    await expect(extractPptxText(oneSlide("x", { deflate: true, declaredSize: 2 * MiB + 1 }))).rejects.toThrow(LIMIT);
    const text = " ".repeat(2 * MiB);
    const ids = Array.from({ length: 8 }, (_, i) => `r${i}`);
    const parse = docStub([[pXml, presentation(...ids)], [rXml, rels(...ids.map(id => rel(id, `slides/${id}.xml`)))], [text, slide([])]]);
    await expect(extractPptxText(zip({ name: PRES, text: pXml }, { name: RELS, text: rXml },
      ...ids.map(id => ({ name: `ppt/slides/${id}.xml`, text, deflate: true }))))).rejects.toThrow(LIMIT);
    expect(parse).toHaveBeenCalledTimes(9);
    docStub([[pXml, presentation(...Array.from({ length: 101 }, (_, i) => `r${i}`))]]);
    await expect(extractPptxText(zip({ name: PRES, text: pXml }))).rejects.toThrow(LIMIT);
  });

  it("rejects wrong DEFLATE output lengths rather than trusting the directory", async () => {
    for (const declaredSize of [1, 10_000]) {
      await expect(extractPptxText(oneSlide("a".repeat(9000), { deflate: true, declaredSize }))).rejects.toThrow(BAD);
    }
  });

  it("fails with a fixed message when a browser API is unavailable", async () => {
    vi.stubGlobal("DOMParser", undefined);
    await expect(extractPptxText(zip({ name: PRES, text: pXml }))).rejects.toThrow("This browser does not support local PPTX import.");
    vi.stubGlobal("DecompressionStream", undefined);
    await expect(extractPptxText(zip({ name: PRES, text: pXml, deflate: true }))).rejects.toThrow("This browser does not support local PPTX import.");
  });
});
