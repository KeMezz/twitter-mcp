const LOCATION_TO_WOEID: Record<string, number> = {
  worldwide: 1,
  global: 1,
  world: 1,
  korea: 23424868,
  "south korea": 23424868,
  kr: 23424868,
  seoul: 1132599,
  busan: 1132447,
  japan: 23424856,
  jp: 23424856,
  tokyo: 1118370,
  osaka: 15015370,
  us: 23424977,
  usa: 23424977,
  "united states": 23424977,
  "new york": 2459115,
  "san francisco": 2487956,
  uk: 23424975,
  "united kingdom": 23424975,
  london: 44418,
  canada: 23424775,
  germany: 23424829,
  france: 23424819,
  singapore: 23424948,
  taiwan: 23424971,
  india: 23424848,
  australia: 23424748,
};

export function resolveWoeid(input?: string | number): { woeid: number; label: string } {
  if (input === undefined || input === "") {
    return { woeid: 1, label: "worldwide" };
  }
  if (typeof input === "number" && Number.isInteger(input) && input > 0) {
    return { woeid: input, label: String(input) };
  }
  const str = String(input).trim();
  if (/^\d+$/.test(str)) {
    return { woeid: Number(str), label: str };
  }
  const normalized = str.toLowerCase();
  const mapped = LOCATION_TO_WOEID[normalized];
  if (mapped !== undefined) {
    return { woeid: mapped, label: normalized };
  }
  throw new Error(
    `Unknown location "${input}". Use a numeric WOEID or one of: ${Object.keys(LOCATION_TO_WOEID).join(", ")}.`,
  );
}
