/** Local-only text import for public PPTX; not a slide renderer. */
const MiB = 1024 * 1024;
const MAX_ARCHIVE = 20 * MiB;
const MAX_PART = 2 * MiB;
const MAX_EXTRACTED = 16 * MiB;
const MAX_ENTRIES = 8192;
const MAX_SLIDES = 100;
const PRESENTATION = "ppt/presentation.xml";
const RELATIONSHIPS = "ppt/_rels/presentation.xml.rels";
const OFFICE = "http://schemas.openxmlformats.org/";
const STRICT = "http://purl.oclc.org/ooxml/";
const P = [OFFICE + "presentationml/2006/main", STRICT + "presentationml/main"];
const A = [OFFICE + "drawingml/2006/main", STRICT + "drawingml/main"];
const R = [OFFICE + "officeDocument/2006/relationships", STRICT + "officeDocument/relationships"];
const PKG = [OFFICE + "package/2006/relationships"];
const TABLE = [OFFICE + "drawingml/2006/table", STRICT + "drawingml/table"];
const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

class PptxError extends Error {}
function invalid(): never { throw new PptxError("This PPTX is damaged or uses an unsupported format."); }
function limit(): never { throw new PptxError("This PPTX exceeds the on-device import limits."); }
function unsupported(): never { throw new PptxError("This browser does not support local PPTX import."); }
function checkAbort(signal?: AbortSignal): void {
  if (signal?.aborted) throw new DOMException("Cancelled.", "AbortError");
}

type Entry = { start: number; compressed: number; size: number; method: number; crc: number };

function zipEntries(data: Uint8Array): Map<string, Entry> {
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  let end = data.length - 22;
  const min = Math.max(0, end - 65535);
  while (end >= min && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== data.length)) end--;
  if (end < min || u16(end + 4) || u16(end + 6) || u16(end + 8) !== u16(end + 10)) invalid();
  const count = u16(end + 10), directory = u32(end + 16);
  if (count > MAX_ENTRIES) limit();
  if (directory + u32(end + 12) !== end) invalid();

  const entries = new Map<string, Entry>();
  const spans: { start: number; end: number }[] = [];
  let pos = directory;
  for (let i = 0; i < count; i++) {
    if (pos + 46 > end || u32(pos) !== 0x02014b50 || u16(pos + 34)) invalid();
    const flags = u16(pos + 8), method = u16(pos + 10), crc = u32(pos + 16);
    const compressed = u32(pos + 20), size = u32(pos + 24), nameLen = u16(pos + 28), local = u32(pos + 42);
    const nameAt = pos + 46, next = nameAt + nameLen + u16(pos + 30) + u16(pos + 32);
    // Permit UTF-8, DEFLATE options, and streaming data descriptors; reject encryption and ZIP64.
    if (!nameLen || next > end || (flags & ~0x080e) || size === 0xffffffff || compressed === 0xffffffff ||
        (method !== 0 && method !== 8) || (method === 0 && compressed !== size)) invalid();
    const nameBytes = data.subarray(nameAt, nameAt + nameLen);
    const name = decoder.decode(nameBytes);
    if (/[\\:\u0000-\u001f\u007f]/u.test(name) ||
        name.replace(/\/$/u, "").split("/").some(p => !p || p === "." || p === "..") || entries.has(name)) invalid();

    if (local + 30 > directory || u32(local) !== 0x04034b50 || u16(local + 6) !== flags ||
        u16(local + 8) !== method || u16(local + 26) !== nameLen) invalid();
    const payload = local + 30 + nameLen + u16(local + 28);
    let spanEnd = payload + compressed;
    if (spanEnd > directory || !nameBytes.every((byte, j) => data[local + 30 + j] === byte)) invalid();
    const descriptor = Boolean(flags & 8);
    const consistent = (value: number, expected: number) => value === expected || (descriptor && value === 0);
    if (!consistent(u32(local + 14), crc) || !consistent(u32(local + 18), compressed) ||
        !consistent(u32(local + 22), size)) invalid();
    if (descriptor) {
      const matches = (at: number) => at + 12 <= directory && u32(at) === crc &&
        u32(at + 4) === compressed && u32(at + 8) === size;
      if (spanEnd + 4 <= directory && u32(spanEnd) === 0x08074b50 && matches(spanEnd + 4)) spanEnd += 16;
      else if (matches(spanEnd)) spanEnd += 12;
      else invalid();
    }
    entries.set(name, { start: payload, compressed, size, method, crc });
    spans.push({ start: local, end: spanEnd });
    pos = next;
  }
  if (pos !== end) invalid();
  spans.sort((left, right) => left.start - right.start);
  for (let i = 1; i < spans.length; i++) if (spans[i - 1]!.end > spans[i]!.start) invalid();
  return entries;
}

const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ (i & 1 ? 0xedb88320 : 0);
  return i;
});
function crc32(bytes: Uint8Array): number {
  let crc = -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255]!;
  return (crc ^ -1) >>> 0;
}

async function inflate(data: Uint8Array, size: number, signal?: AbortSignal): Promise<Uint8Array> {
  if (typeof DecompressionStream !== "function") unsupported();
  let decompressor: DecompressionStream;
  try { decompressor = new DecompressionStream("deflate-raw"); }
  catch { unsupported(); }
  let offset = 0;
  const source = new ReadableStream<Uint8Array<ArrayBuffer>>({
    pull(controller) {
      // Feed small chunks so a highly compressible input cannot produce a large burst per write.
      if (offset === data.length) { controller.close(); return; }
      const next = Math.min(offset + 4096, data.length);
      controller.enqueue(new Uint8Array(data.subarray(offset, next)));
      offset = next;
    },
  });
  const reader = source.pipeThrough(decompressor).getReader();
  const cancel = () => { void reader.cancel().catch(() => undefined); };
  signal?.addEventListener("abort", cancel, { once: true });
  const result = new Uint8Array(size);
  let written = 0;
  try {
    for (;;) {
      checkAbort(signal);
      const { value, done } = await reader.read();
      checkAbort(signal);
      if (done) break;
      if (value.length > size - written) invalid();
      result.set(value, written);
      written += value.length;
    }
    if (written !== size) invalid();
    return result;
  } finally {
    signal?.removeEventListener("abort", cancel);
    cancel();
    reader.releaseLock();
  }
}

function named(el: Element | null, ns: readonly string[], name: string): el is Element {
  return el !== null && ns.includes(el.namespaceURI ?? "") && el.localName === name;
}
function* children(el: Element | null): Generator<Element> {
  for (let node = el?.firstElementChild; node; node = node.nextElementSibling) yield node;
}
function child(el: Element | null, ns: readonly string[], name: string): Element | null {
  for (const node of children(el)) if (named(node, ns, name)) return node;
  return null;
}

function xmlRoot(bytes: Uint8Array, ns: readonly string[], name: string): Element {
  const xml = decoder.decode(bytes).replace(/^\uFEFF/u, "");
  // UTF-8 only. Disable DTDs/entities and non-declaration processing instructions before parsing.
  if (xml.includes("\0") || /<!\s*(?:doctype|entity)\b/iu.test(xml) ||
      xml.replace(/^<\?xml\s[^?]*\?>/u, "").includes("<?")) invalid();
  if (typeof DOMParser !== "function") unsupported();
  const parsed = new DOMParser().parseFromString(xml, "application/xml");
  if (parsed.doctype || !named(parsed.documentElement, ns, name) ||
      parsed.getElementsByTagNameNS("*", "parsererror").length) invalid();
  return parsed.documentElement;
}

function slidePath(target: string | null): string {
  if (!target || /[\\:%?#\s\u0000-\u001f\u007f]/u.test(target)) invalid();
  const path = target.startsWith("/") ? [] : ["ppt"];
  for (const part of target.replace(/^\//u, "").split("/")) {
    if (!part) invalid();
    if (part === ".") continue;
    if (part === "..") { if (!path.length) invalid(); path.pop(); }
    else path.push(part);
  }
  const resolved = path.join("/");
  if (!resolved.endsWith(".xml") || resolved === PRESENTATION || resolved === RELATIONSHIPS) invalid();
  return resolved;
}

const isTrue = (value: string | null) => /^(?:1|true)$/u.test(value?.trim() ?? "");
const isFalse = (value: string | null) => /^(?:0|false)$/u.test(value?.trim() ?? "");

function textBody(body: Element | null): string {
  const lines: string[] = [];
  for (const paragraph of children(body)) {
    if (!named(paragraph, A, "p")) continue;
    const runs: string[] = [];
    for (const run of children(paragraph)) {
      if (named(run, A, "r")) {
        const text = child(run, A, "t");
        if (text && !text.firstElementChild) runs.push(text.textContent ?? "");
      } else if (named(run, A, "br")) runs.push("\n");
    }
    lines.push(runs.join(""));
  }
  return lines.join("\n").trim();
}

function tableText(frame: Element): string {
  const graphic = child(child(frame, A, "graphic"), A, "graphicData");
  if (!graphic || !TABLE.includes(graphic.getAttribute("uri") ?? "")) return "";
  const rows: string[] = [];
  for (const row of children(child(graphic, A, "tbl"))) {
    if (!named(row, A, "tr")) continue;
    const cells: string[] = [];
    for (const cell of children(row)) {
      if (!named(cell, A, "tc")) continue;
      cells.push(isTrue(cell.getAttribute("hMerge")) || isTrue(cell.getAttribute("vMerge")) ? "" : textBody(child(cell, A, "txBody")));
    }
    rows.push(cells.join("\t"));
  }
  return rows.join("\n");
}

function coordinate(el: Element | null, key: string): number {
  const raw = el?.getAttribute(key)?.trim();
  const value = raw && /^-?\d+$/u.test(raw) ? Number(raw) : NaN;
  return Number.isSafeInteger(value) ? value : NaN;
}

function offSlide(transform: Element | null, width: number, height: number): boolean {
  const offset = child(transform, A, "off"), extent = child(transform, A, "ext");
  const x = coordinate(offset, "x"), y = coordinate(offset, "y");
  const w = coordinate(extent, "cx"), h = coordinate(extent, "cy");
  const rotation = transform?.hasAttribute("rot") ? coordinate(transform, "rot") : 0;
  if (![x, y, w, h, rotation].every(Number.isFinite) || w <= 0 || h <= 0) return false;
  const radians = (rotation % 21600000) * Math.PI / 10800000;
  const cos = Math.abs(Math.cos(radians)), sin = Math.abs(Math.sin(radians));
  const halfW = (cos * w + sin * h) / 2, halfH = (sin * w + cos * h) / 2;
  const centerX = x + w / 2, centerY = y + h / 2;
  return centerX + halfW <= 0 || centerY + halfH <= 0 || centerX - halfW >= width || centerY - halfH >= height;
}

function slideText(slide: Element, width: number, height: number): string {
  const tree = child(child(slide, P, "cSld"), P, "spTree");
  if (!tree) invalid();
  const blocks: string[] = [];
  // Traverse groups without recursion; no off-slide inference for transformed group children.
  const stack = [children(tree)];
  while (stack.length) {
    const next = stack[stack.length - 1]!.next();
    if (next.done) { stack.pop(); continue; }
    const shape = next.value;
    const group = named(shape, P, "grpSp"), frame = named(shape, P, "graphicFrame");
    if (!group && !frame && !named(shape, P, "sp")) continue;
    const nv = child(shape, P, group ? "nvGrpSpPr" : frame ? "nvGraphicFramePr" : "nvSpPr");
    if (isTrue(child(nv, P, "cNvPr")?.getAttribute("hidden") ?? null)) continue;
    if (group) { stack.push(children(shape)); continue; }
    const transform = frame ? child(shape, P, "xfrm") : child(child(shape, P, "spPr"), A, "xfrm");
    if (stack.length === 1 && width > 0 && height > 0 && offSlide(transform, width, height)) continue;
    const text = frame ? tableText(shape) : textBody(child(shape, P, "txBody"));
    if (text.trim()) blocks.push(text);
  }
  return blocks.join("\n");
}

/** One-based source slide numbers; pageCount includes hidden slides, pages does not. */
export async function extractPptxText(data: Uint8Array, signal?: AbortSignal): Promise<{ pages: { page: number; text: string }[]; pageCount: number }> {
  try {
    checkAbort(signal);
    if (data.byteLength > MAX_ARCHIVE) limit();
    const entries = zipEntries(data);
    let extracted = 0;
    async function read(path: string, ns: readonly string[], root: string): Promise<Element> {
      checkAbort(signal);
      const entry = entries.get(path);
      if (!entry) invalid();
      extracted += entry.size;
      if (entry.size > MAX_PART || extracted > MAX_EXTRACTED) limit();
      const compressed = data.subarray(entry.start, entry.start + entry.compressed);
      const bytes = entry.method === 0 ? compressed : await inflate(compressed, entry.size, signal);
      checkAbort(signal);
      if (crc32(bytes) !== entry.crc) invalid();
      return xmlRoot(bytes, ns, root);
    }

    const presentation = await read(PRESENTATION, P, "presentation");
    const order: string[] = [];
    const seenIds = new Set<string>();
    for (const slide of children(child(presentation, P, "sldIdLst"))) {
      if (!named(slide, P, "sldId")) continue;
      const id = slide.getAttributeNS(R[0]!, "id") ?? slide.getAttributeNS(R[1]!, "id");
      if (!id || seenIds.has(id)) invalid();
      seenIds.add(id);
      order.push(id);
      if (order.length > MAX_SLIDES) limit();
    }
    const pages: { page: number; text: string }[] = [];
    if (order.length === 0) return { pages, pageCount: 0 };
    const size = child(presentation, P, "sldSz"), width = coordinate(size, "cx"), height = coordinate(size, "cy");
    const relationships = new Map<string, Element>();
    for (const rel of children(await read(RELATIONSHIPS, PKG, "Relationships"))) {
      if (!named(rel, PKG, "Relationship")) continue;
      const id = rel.getAttribute("Id");
      if (!id || relationships.has(id)) invalid();
      relationships.set(id, rel);
    }
    const visited = new Set<string>();
    for (const [index, id] of order.entries()) {
      // Yield between batches so stored-only decks do not block phone UI or an abort event.
      if (index > 0 && index % 8 === 0) await new Promise<void>(resolve => setTimeout(resolve, 0));
      checkAbort(signal);
      const rel = relationships.get(id);
      if (!rel || !R.some(ns => rel.getAttribute("Type") === ns + "/slide")) invalid();
      const mode = rel.getAttribute("TargetMode");
      if (mode !== null && mode !== "Internal") invalid();
      const path = slidePath(rel.getAttribute("Target"));
      if (visited.has(path)) invalid();
      visited.add(path);
      const slide = await read(path, P, "sld");
      if (!isFalse(slide.getAttribute("show"))) pages.push({ page: index + 1, text: slideText(slide, width, height) });
    }
    checkAbort(signal);
    return { pages, pageCount: order.length };
  } catch (error) {
    // Browser diagnostics, caller abort reasons, ZIP names and XML text must never escape as errors.
    checkAbort(signal);
    if (error instanceof PptxError) throw error;
    invalid();
  }
}
