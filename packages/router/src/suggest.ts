import type { SkillMeta } from "@skill-hub/core";
import { tokenize } from "./tokenize.js";

type SuggestionSkill = Pick<SkillMeta, "name"> &
  Partial<Pick<SkillMeta, "description" | "keywords">>;

function normalizeName(name: string): string {
  return name
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "-")
    .replace(/^-|-$/g, "");
}

/** Returns registered names only. Normalization and fuzzy matches never affect exact reads. */
export function suggestSkillNames(
  input: string,
  skills: readonly SuggestionSkill[],
  limit = 3,
): string[] {
  const query = normalizeName(input);
  if (!query || !Number.isFinite(limit) || limit < 1) return [];
  const topK = Math.floor(limit);
  const unique = [...new Map(skills.map((skill) => [skill.name, skill])).values()];
  const nameMatches: Array<{ name: string; rank: number; distance: number }> = [];
  const maxEdits = query.length < 3 ? 0 : Math.max(1, Math.min(3, Math.floor(query.length / 4)));

  for (const { name } of unique) {
    const normalized = normalizeName(name);
    if (!normalized) continue;
    const lengthDiff = Math.abs(query.length - normalized.length);
    if (normalized === query) {
      nameMatches.push({ name, rank: 0, distance: 0 });
    } else if (normalized.startsWith(query) || normalized.includes(query)) {
      nameMatches.push({ name, rank: normalized.startsWith(query) ? 1 : 2, distance: lengthDiff });
    } else if (maxEdits > 0 && lengthDiff <= maxEdits && query.length <= 128) {
      const distance = damerauLevenshtein(query, normalized);
      if (distance <= maxEdits) nameMatches.push({ name, rank: 3, distance });
    }
  }
  nameMatches.sort(
    (a, b) => a.rank - b.rank || a.distance - b.distance || a.name.localeCompare(b.name),
  );
  const names = nameMatches.slice(0, topK).map(({ name }) => name);
  if (names.length < topK) {
    const selected = new Set(names);
    names.push(...bm25Matches(query, unique, selected).slice(0, topK - names.length));
  }
  return names;
}

/** Unrestricted Damerau-Levenshtein, including adjacent transpositions. */
function damerauLevenshtein(a: string, b: string): number {
  const width = b.length + 2;
  const matrix = new Uint16Array((a.length + 2) * width);
  const sentinel = a.length + b.length;
  matrix[0] = sentinel;
  for (let i = 0; i <= a.length; i++) {
    matrix[(i + 1) * width] = sentinel;
    matrix[(i + 1) * width + 1] = i;
  }
  for (let j = 0; j <= b.length; j++) {
    matrix[j + 1] = sentinel;
    matrix[width + j + 1] = j;
  }
  const lastRow = new Map<string, number>();
  for (let i = 1; i <= a.length; i++) {
    let lastColumn = 0;
    for (let j = 1; j <= b.length; j++) {
      const prevRow = lastRow.get(b[j - 1]!) ?? 0;
      const prevColumn = lastColumn;
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      if (cost === 0) lastColumn = j;
      matrix[(i + 1) * width + j + 1] = Math.min(
        matrix[i * width + j]! + cost,
        matrix[(i + 1) * width + j]! + 1,
        matrix[i * width + j + 1]! + 1,
        matrix[prevRow * width + prevColumn]! + i - prevRow + j - prevColumn - 1,
      );
    }
    lastRow.set(a[i - 1]!, i);
  }
  return matrix[(a.length + 1) * width + b.length + 1]!;
}

function bm25Matches(
  query: string,
  skills: readonly SuggestionSkill[],
  selected: ReadonlySet<string>,
): string[] {
  const terms = tokenize(query);
  if (terms.length === 0 || skills.length === 0) return [];
  const df = terms.map(() => 0);
  let totalLength = 0;
  const docs = skills.map(({ name, description, keywords }) => {
    const fields = [
      [new Set(tokenize(normalizeName(name))), 3],
      [new Set(tokenize(keywords?.join(" ").normalize("NFKC") ?? "")), 3],
      [new Set(tokenize(description?.normalize("NFKC") ?? "")), 1],
    ] as const;
    const length = fields.reduce((sum, [tokens, weight]) => sum + tokens.size * weight, 0) || 1;
    totalLength += length;
    const frequencies = terms.map((term, i) => {
      const frequency = fields.reduce(
        (sum, [tokens, weight]) => sum + (tokens.has(term) ? weight : 0),
        0,
      );
      if (frequency > 0) df[i] = df[i]! + 1;
      return frequency;
    });
    return { name, length, frequencies };
  });
  const averageLength = totalLength / docs.length;
  const idf = df.map((count) => Math.log(1 + (docs.length - count + 0.5) / (count + 0.5)));
  return docs
    .filter(({ name }) => !selected.has(name))
    .map(({ name, length, frequencies }) => ({
      name,
      score: frequencies.reduce(
        (sum, frequency, i) =>
          sum +
          (idf[i]! * frequency * 2.2) /
            (frequency + 1.2 * (0.25 + (0.75 * length) / averageLength)),
        0,
      ),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) => b.score - a.score || a.name.localeCompare(b.name))
    .map(({ name }) => name);
}
