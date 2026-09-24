import data from "./unicode-data.json";

type Unit = { cp: number; start: number; end: number };
const decomp: Record<string, number[]> = data.decomp;
const ccc: Record<string, number> = data.ccc;
const compose: Record<string, number> = data.compose;
const fold: Record<string, number[]> = data.fold;
const encoder = new TextEncoder();
const cls = (cp: number) => ccc[cp] ?? 0;
const inside = (cp: number, ranges: number[][]) => ranges.some((r) => cp >= r[0]! && cp <= r[1]!);
const latin = (cp: number) => inside(cp, data.latin);
const word = (cp: number) => cp === 95 || latin(cp) || inside(cp, data.decimal) || cls(cp) !== 0;
function decomposed(u: Unit): Unit[] {
  const n = u.cp - 0xac00;
  if (n >= 0 && n < 11172) {
    const l = 0x1100 + Math.floor(n / 588),
      v = 0x1161 + Math.floor((n % 588) / 28),
      t = n % 28;
    return [l, v, ...(t ? [0x11a7 + t] : [])].map((cp) => ({ ...u, cp }));
  }
  const d = decomp[u.cp];
  return d ? d.flatMap((cp) => decomposed({ ...u, cp })) : [u];
}
function composite(a: number, b: number): number | undefined {
  if (a >= 0x1100 && a < 0x1113 && b >= 0x1161 && b < 0x1176)
    return 0xac00 + ((a - 0x1100) * 21 + b - 0x1161) * 28;
  if (a >= 0xac00 && a < 0xd7a4 && (a - 0xac00) % 28 === 0 && b > 0x11a7 && b < 0x11c3)
    return a + b - 0x11a7;
  return compose[`${a},${b}`];
}
function units(text: string): Unit[] {
  if (!text.isWellFormed()) throw new Error("invalid_unicode");
  const decompositions: Unit[] = [];
  let byte = 0;
  for (const ch of text) {
    const point = ch.codePointAt(0) ?? 0;
    const end = byte + (point < 0x80 ? 1 : point < 0x800 ? 2 : point < 0x10000 ? 3 : 4);
    decompositions.push(...decomposed({ cp: ch.codePointAt(0)!, start: byte, end }));
    byte = end;
  }
  // Canonical ordering, using stable sort rather than quadratic insertion on hostile combining runs.
  let begin = 0;
  for (let i = 0; i <= decompositions.length; i++)
    if (i === decompositions.length || cls(decompositions[i]!.cp) === 0) {
      const sorted = decompositions.slice(begin, i).sort((a, b) => cls(a.cp) - cls(b.cp));
      for (let k = 0; k < sorted.length; k++) decompositions[begin + k] = sorted[k]!;
      begin = i + 1;
    }
  const out: Unit[] = [];
  let starter = -1,
    lastClass = 0;
  for (const u of decompositions) {
    const c = cls(u.cp);
    const existing = out[starter];
    const joined =
      existing && (lastClass === 0 || lastClass < c) ? composite(existing.cp, u.cp) : undefined;
    if (joined !== undefined && existing) {
      out[starter] = {
        cp: joined,
        start: Math.min(existing.start, u.start),
        end: Math.max(existing.end, u.end),
      };
    } else {
      if (c === 0) starter = out.length;
      out.push(u);
      lastClass = c;
    }
  }
  return out;
}
export function normalizeNFKC(text: string): string {
  return units(text)
    .map((x) => String.fromCodePoint(x.cp))
    .join("");
}
function isAscii(text: string) {
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 127) return false;
  return true;
}
function normalized(text: string) {
  if (isAscii(text)) {
    const value = text.replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
    const starts = new Uint32Array(value.length),
      ends = new Uint32Array(value.length),
      cps = new Uint32Array(value.length);
    for (let n = 0; n < value.length; n++) {
      starts[n] = n;
      ends[n] = n + 1;
      cps[n] = value.charCodeAt(n);
    }
    return { value, starts, ends, cps };
  }
  const source = units(text);
  let length = 0;
  for (const u of source) for (const cp of fold[u.cp] ?? [u.cp]) length += cp > 0xffff ? 2 : 1;
  const starts = new Uint32Array(length),
    ends = new Uint32Array(length),
    cps = new Uint32Array(length);
  let value = "",
    offset = 0;
  for (const u of source)
    for (const cp of fold[u.cp] ?? [u.cp]) {
      const ch = String.fromCodePoint(cp);
      value += ch;
      for (let n = 0; n < ch.length; n++) {
        starts[offset] = u.start;
        ends[offset] = u.end;
        cps[offset] = cp;
        offset++;
      }
    }
  return { value, starts, ends, cps };
}
export function normalizeText(text: string): string {
  return normalized(text).value;
}
export interface TextMatch {
  start: number;
  end: number;
  quote: string;
}
export function createMatcher(text: string) {
  const n = normalized(text),
    bytes = encoder.encode(text);
  const matcher = (keyword: string): TextMatch[] => {
    const needle = normalizeText(keyword);
    if (!needle.trim()) return [];
    const boundary = [...needle].every(
      (ch) =>
        latin(ch.codePointAt(0)!) ||
        inside(ch.codePointAt(0)!, data.decimal) ||
        " '-’".includes(ch),
    );
    const result: TextMatch[] = [];
    let scans = 0;
    for (let at = n.value.indexOf(needle); at !== -1; at = n.value.indexOf(needle, at + 1)) {
      if (++scans > 1024) {
        matcher.scan_limited = true;
        break;
      }
      if (
        boundary &&
        ((at > 0 && word(n.cps[at - 1]!)) ||
          (at + needle.length < n.cps.length && word(n.cps[at + needle.length]!)))
      )
        continue;
      let start = Infinity,
        end = 0;
      for (let k = at; k < at + needle.length; k++) {
        start = Math.min(start, n.starts[k]!);
        end = Math.max(end, n.ends[k]!);
      }
      result.push({ start, end, quote: new TextDecoder().decode(bytes.slice(start, end)) });
      if (result.length === 8) break;
    }
    return result;
  };
  matcher.scan_limited = false;
  return matcher;
}
export const matchText = (text: string, keyword: string) => createMatcher(text)(keyword);
export function readingEstimate(text: string): { minutes: number; unsupported_script: boolean } {
  let unsupported = 0,
    nonWhitespace = 0;
  let han = 0,
    words = 0,
    inWord = false;
  const chars = [...text];
  for (let i = 0; i < chars.length; i++) {
    const cp = chars[i]!.codePointAt(0)!;
    if (!" \t\r\n\f\v".includes(chars[i]!)) nonWhitespace++;
    if (inside(cp, data.han)) han++;
    else if (!latin(cp) && inside(cp, data.letters)) unsupported++;
    if (latin(cp)) {
      if (!inWord) words++;
      inWord = true;
    } else if (
      !(
        "'’-".includes(chars[i]!) &&
        inWord &&
        i + 1 < chars.length &&
        latin(chars[i + 1]!.codePointAt(0)!)
      )
    )
      inWord = false;
  }
  return {
    minutes: Math.ceil(Math.max((han + unsupported) / 400 + words / 200, nonWhitespace / 1200) + 3),
    unsupported_script:
      unsupported > 0 || nonWhitespace / 1200 > (han + unsupported) / 400 + words / 200,
  };
}
export function compareIds(a: string, b: string): number {
  const aa = Array.from(a, (x) => x.codePointAt(0)!),
    bb = Array.from(b, (x) => x.codePointAt(0)!);
  for (let i = 0; i < Math.min(aa.length, bb.length); i++)
    if (aa[i] !== bb[i]) return aa[i]! - bb[i]!;
  return aa.length - bb.length;
}
