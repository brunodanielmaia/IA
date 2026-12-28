import { HarnessError } from "./errors.js";

type YamlValue = string | number | boolean | null | YamlValue[] | { [key: string]: YamlValue };

interface Line {
  indent: number;
  text: string;
  raw: string;
  number: number;
}

export function parseYaml(source: string): unknown {
  const lines = tokenize(source);
  if (lines.length === 0) {
    return {};
  }
  const [value, next] = parseBlock(lines, 0, lines[0]?.indent ?? 0);
  if (next < lines.length) {
    throw new HarnessError("YAML", `Unexpected content at line ${lines[next]?.number ?? "?"}`);
  }
  return value;
}

function tokenize(source: string): Line[] {
  const lines: Line[] = [];
  const rawLines = source.replace(/^\uFEFF/, "").split(/\r?\n/);
  for (let i = 0; i < rawLines.length; i += 1) {
    const raw = rawLines[i] ?? "";
    if (raw.trim() === "" || raw.trim() === "---" || raw.trim().startsWith("#")) {
      continue;
    }
    const indent = raw.match(/^ */)?.[0].length ?? 0;
    if (raw.slice(0, indent).includes("\t")) {
      throw new HarnessError("YAML", `Tabs are not supported (line ${i + 1})`);
    }
    lines.push({
      indent,
      text: stripComment(raw.slice(indent)).trimEnd(),
      raw,
      number: i + 1,
    });
  }
  return lines;
}

function stripComment(text: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (char === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (char === "#" && !inSingle && !inDouble) {
      return text.slice(0, i);
    }
  }
  return text;
}

function parseBlock(lines: Line[], start: number, indent: number): [YamlValue, number] {
  const first = lines[start];
  if (!first) {
    return [null, start];
  }
  if (first.text.startsWith("- ") || first.text === "-") {
    return parseList(lines, start, indent);
  }
  return parseMap(lines, start, indent);
}

function parseMap(lines: Line[], start: number, indent: number): [YamlValue, number] {
  const result: { [key: string]: YamlValue } = {};
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      throw new HarnessError("YAML", `Unexpected indent at line ${line.number}`);
    }
    if (line.text.startsWith("- ") || line.text === "-") {
      break;
    }
    const colon = findColon(line.text);
    if (colon < 0) {
      throw new HarnessError("YAML", `Expected key at line ${line.number}`);
    }
    const key = unquote(line.text.slice(0, colon).trim());
    const rest = line.text.slice(colon + 1).trim();
    i += 1;
    if (rest === "") {
      const next = lines[i];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, i, next.indent);
        result[key] = child;
        i = nextIndex;
      } else {
        result[key] = null;
      }
    } else {
      result[key] = parseScalar(rest);
    }
  }
  return [result, i];
}

function parseList(lines: Line[], start: number, indent: number): [YamlValue, number] {
  const result: YamlValue[] = [];
  let i = start;
  while (i < lines.length) {
    const line = lines[i];
    if (!line || line.indent < indent) {
      break;
    }
    if (line.indent > indent) {
      throw new HarnessError("YAML", `Unexpected indent at line ${line.number}`);
    }
    if (!(line.text.startsWith("- ") || line.text === "-")) {
      break;
    }
    const rest = line.text === "-" ? "" : line.text.slice(2).trim();
    i += 1;
    if (rest === "") {
      const next = lines[i];
      if (next && next.indent > indent) {
        const [child, nextIndex] = parseBlock(lines, i, next.indent);
        result.push(child);
        i = nextIndex;
      } else {
        result.push(null);
      }
      continue;
    }
    const colon = findColon(rest);
    if (colon >= 0 && !isQuoted(rest)) {
      const nestedLines: Line[] = [
        { indent: indent + 2, text: rest, raw: rest, number: line.number },
      ];
      while (i < lines.length) {
        const nested = lines[i];
        if (!nested || nested.indent <= indent) {
          break;
        }
        nestedLines.push(nested);
        i += 1;
      }
      const [child] = parseMap(nestedLines, 0, indent + 2);
      result.push(child);
    } else {
      result.push(parseScalar(rest));
    }
  }
  return [result, i];
}

function findColon(text: string): number {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (char === '"' && !inSingle) {
      inDouble = !inDouble;
    } else if (char === ":" && !inSingle && !inDouble) {
      const next = text[i + 1];
      if (next === undefined || next === " ") {
        return i;
      }
    }
  }
  return -1;
}

function parseScalar(text: string): YamlValue {
  if (text.startsWith("[") && text.endsWith("]")) {
    return parseInlineList(text);
  }
  if (text.startsWith("{") && text.endsWith("}")) {
    throw new HarnessError("YAML", "Inline maps are not supported");
  }
  if (isQuoted(text)) {
    return unquote(text);
  }
  if (text === "true") return true;
  if (text === "false") return false;
  if (text === "null" || text === "~") return null;
  if (/^-?\d+$/.test(text)) return Number(text);
  if (/^-?\d+\.\d+$/.test(text)) return Number(text);
  return text;
}

function parseInlineList(text: string): YamlValue[] {
  const inner = text.slice(1, -1).trim();
  if (inner === "") {
    return [];
  }
  const items: YamlValue[] = [];
  let current = "";
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < inner.length; i += 1) {
    const char = inner[i] ?? "";
    if (char === "'" && !inDouble) {
      inSingle = !inSingle;
      current += char;
      continue;
    }
    if (char === '"' && !inSingle) {
      inDouble = !inDouble;
      current += char;
      continue;
    }
    if (char === "," && !inSingle && !inDouble) {
      items.push(parseScalar(current.trim()));
      current = "";
      continue;
    }
    current += char;
  }
  if (current.trim() !== "") {
    items.push(parseScalar(current.trim()));
  }
  return items;
}

function isQuoted(text: string): boolean {
  return (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  );
}

function unquote(text: string): string {
  if (text.startsWith('"') && text.endsWith('"')) {
    return text.slice(1, -1).replaceAll('\\"', '"').replaceAll("\\n", "\n");
  }
  if (text.startsWith("'") && text.endsWith("'")) {
    return text.slice(1, -1).replaceAll("''", "'");
  }
  return text;
}
