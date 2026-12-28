export function matchGlob(pattern: string, value: string): boolean {
  const normalizedPattern = pattern.replaceAll("\\", "/");
  const normalizedValue = value.replaceAll("\\", "/");
  const regex = globToRegExp(normalizedPattern);
  return regex.test(normalizedValue);
}

export function matchesAny(patterns: string[] | undefined, value: string): boolean {
  if (!patterns || patterns.length === 0) {
    return false;
  }
  return patterns.some((pattern) => matchGlob(pattern, value));
}

function globToRegExp(pattern: string): RegExp {
  let i = 0;
  let out = "^";
  while (i < pattern.length) {
    const char = pattern[i];
    if (char === "*") {
      const isDouble = pattern[i + 1] === "*";
      if (isDouble) {
        const after = pattern[i + 2];
        if (after === "/") {
          out += "(?:.*/)?";
          i += 3;
          continue;
        }
        out += ".*";
        i += 2;
        continue;
      }
      out += "[^/]*";
      i += 1;
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      i += 1;
      continue;
    }
    if ("+.^${}()|[]\\".includes(char ?? "")) {
      out += `\\${char}`;
      i += 1;
      continue;
    }
    out += char;
    i += 1;
  }
  out += "$";
  return new RegExp(out);
}
