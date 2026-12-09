export interface SchemeIdentity {
  id: string;
  amcId: string;
  name: string;
  aliases: readonly string[];
}

export type MatchResult =
  | { status: "matched"; schemeId: string }
  | { status: "review"; candidateIds: string[]; reason: "ambiguous" | "unmatched" };

/** Strips filing boilerplate ("Draft SID:", "- Draft Scheme Information Document", "(Revised)") from a title. */
export function cleanTitle(value: string): string {
  return value.normalize("NFKC").trim()
    .replace(/^(?:draft\s+)?(?:scheme information document|key information memorandum|sid|kim)\s*[:–—-]\s*/iu, "")
    .replace(/\s*[-–—:]?\s*\(?(?:draft\s+)?(?:scheme information document|key information memorandum|sid|kim)\)?\s*$/iu, "")
    .replace(/\s*\((?:revised|re-?filed|addendum|updated)[^)]*\)\s*$/iu, "")
    .trim();
}

function normalizeTitle(value: string): string {
  return cleanTitle(value)
    .toLowerCase()
    .replace(/^(?:draft\s+)?(?:scheme information document|key information memorandum)\s*[:–—-]?\s*/u, "")
    .replace(/\b(nifty|sensex)\s*(\d+)/g, "$1 $2")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
}

export function matchDocument(
  title: string,
  amcId: string,
  schemes: readonly SchemeIdentity[],
): MatchResult {
  const normalizedTitle = normalizeTitle(title);
  if (!normalizedTitle) {
    return { status: "review", candidateIds: [], reason: "unmatched" };
  }

  const matchingIds = new Set<string>();
  for (const scheme of schemes) {
    if (scheme.amcId === amcId &&
        [scheme.name, ...scheme.aliases].some(name => normalizeTitle(name) === normalizedTitle)) {
      matchingIds.add(scheme.id);
    }
  }

  const candidateIds = [...matchingIds].sort();
  if (candidateIds.length === 1) {
    return { status: "matched", schemeId: candidateIds[0] };
  }

  return {
    status: "review",
    candidateIds,
    reason: candidateIds.length ? "ambiguous" : "unmatched",
  };
}

