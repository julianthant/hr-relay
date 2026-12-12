interface PersonOrgNameSearchAttempt {
  readonly lastName: string;
  readonly name: string;
}

function titleCasePersonToken(token: string): string {
  return token
    .split(/([-' ])/)
    .map((part) => {
      if (part === "-" || part === "'" || part === " ") return part;
      if (part.length === 0) return part;
      return `${part[0]?.toUpperCase() ?? ""}${part.slice(1).toLowerCase()}`;
    })
    .join("");
}

function displayPersonName(raw: string): string {
  const trimmed = raw.trim().replace(/\s+/g, " ");
  const commaIndex = trimmed.indexOf(",");
  const titleCaseTokens = (value: string): string => value
    .split(/\s+/)
    .filter(Boolean)
    .map(titleCasePersonToken)
    .join(" ");
  if (commaIndex === -1) return titleCaseTokens(trimmed).replace(/\.\s*$/, "").trim();
  const last = trimmed.slice(0, commaIndex).trim();
  const rest = trimmed.slice(commaIndex + 1).trim();
  if (last.length === 0 || rest.length === 0) return trimmed.replace(/\.\s*$/, "").trim();
  return `${titleCaseTokens(last)}, ${titleCaseTokens(rest)}`.replace(/\.\s*$/, "").trim();
}

function canonicalPersonNameKey(raw: string): string {
  return raw.toLowerCase().replaceAll(",", " ").replace(/\s+/g, " ").trim();
}

function toLastFirstSearchName(raw: string): string {
  const display = displayPersonName(raw);
  if (display.includes(",")) {
    const [last, ...rest] = display.split(",").map((part) => part.trim()).filter(Boolean);
    if (last === undefined || rest.length === 0) return display;
    return displayPersonName(`${last}, ${rest.join(" ")}`);
  }
  const parts = display.split(/\s+/).filter(Boolean);
  if (parts.length < 2) return display;
  if (parts.length === 2) return displayPersonName(`${parts[1]}, ${parts[0]}`);
  if (/^[A-Z]\.?$/i.test(parts[1] ?? "")) {
    return displayPersonName(`${parts.slice(2).join(" ")}, ${parts[0]} ${parts[1]}`);
  }
  if (parts.length >= 4) {
    return displayPersonName(`${parts.slice(-2).join(" ")}, ${parts.slice(0, -2).join(" ")}`);
  }
  return displayPersonName(`${parts.at(-1) ?? ""}, ${parts.slice(0, -1).join(" ")}`);
}

export function buildLastFirstSearchNames(raw: string): readonly string[] {
  const display = displayPersonName(raw);
  if (display.length === 0) return [];
  const values: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const normalized = displayPersonName(value);
    if (normalized.length === 0) return;
    const key = canonicalPersonNameKey(normalized);
    if (seen.has(key)) return;
    seen.add(key);
    values.push(normalized);
  };
  add(toLastFirstSearchName(display));
  if (display.includes(",")) return values;
  const parts = display.split(/\s+/).filter(Boolean);
  if (parts.length >= 2) add(`${parts[0]}, ${parts.slice(1).join(" ")}`);
  if (parts.length >= 3) add(`${parts.slice(0, 2).join(" ")}, ${parts.slice(2).join(" ")}`);
  return values;
}

function parseLastFirstName(input: string): Readonly<{
  lastName: string;
  first: string;
  middle: string | null;
}> {
  const display = displayPersonName(input);
  const commaIndex = display.indexOf(",");
  if (commaIndex === -1) {
    throw new Error(`Person Org name ${JSON.stringify(input)} is not in Last, First form`);
  }
  const lastName = display.slice(0, commaIndex).trim();
  const rest = display.slice(commaIndex + 1).trim().split(/\s+/).filter(Boolean);
  const first = rest[0];
  if (lastName.length === 0 || first === undefined) {
    throw new Error(`Person Org name ${JSON.stringify(input)} is missing a last or given name`);
  }
  return { lastName, first, middle: rest.length > 1 ? rest.slice(1).join(" ") : null };
}

export function buildPersonOrgNameSearchAttempts(input: Readonly<{
  lastName: string;
  first: string;
  middle: string | null;
}>): readonly PersonOrgNameSearchAttempt[] {
  const attempts: PersonOrgNameSearchAttempt[] = [];
  const seen = new Set<string>();
  const add = (lastName: string, name: string): void => {
    const normalizedLast = lastName.trim();
    const normalizedName = name.trim();
    if (normalizedLast.length === 0) return;
    const key = `${normalizedLast.toLowerCase()}\u0000${normalizedName.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    attempts.push({ lastName: normalizedLast, name: normalizedName });
  };
  add(input.lastName, input.middle === null ? input.first : `${input.first} ${input.middle}`);
  if (input.middle !== null) {
    add(input.lastName, input.first);
    add(input.lastName, input.middle);
  }
  for (const token of input.lastName.split(/\s+/).filter(Boolean)) {
    if (input.lastName.includes(" ")) add(token, input.first);
  }
  return attempts;
}

export function toLastFirstName(fullName: string, lastName: string): string {
  const normalizedFull = fullName.trim().replace(/\s+/g, " ");
  if (normalizedFull.includes(",")) return displayPersonName(normalizedFull);
  const normalizedLast = lastName.trim().replace(/\s+/g, " ");
  if (normalizedLast.length === 0) throw new Error(`Person Org cannot normalize displayed name ${fullName}`);
  const escapedLast = normalizedLast.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const trailingLast = new RegExp(`\\s+${escapedLast}$`, "i");
  if (!trailingLast.test(normalizedFull)) {
    throw new Error(
      `Person Org displayed name ${JSON.stringify(fullName)} does not end with expected last name ${JSON.stringify(lastName)}`,
    );
  }
  const givenNames = normalizedFull.replace(trailingLast, "").trim();
  if (givenNames.length === 0) throw new Error(`Person Org displayed name ${fullName} has no given name`);
  return displayPersonName(`${normalizedLast}, ${givenNames}`);
}

export function lastNameFromDisplayedName(displayedName: string): string {
  const normalized = displayedName.trim().replace(/\s+/g, " ");
  if (normalized.includes(",")) {
    const last = normalized.split(",", 1)[0]?.trim();
    if (last !== undefined && last.length > 0) return last;
  }
  const last = normalized.split(" ").at(-1);
  if (last === undefined || last.length === 0) {
    throw new Error(`Person Org displayed name ${JSON.stringify(displayedName)} has no last-name token`);
  }
  return last;
}

export function nameSearchPlan(name: string) {
  const searchNames = buildLastFirstSearchNames(name);
  const requestedLastName = parseLastFirstName(toLastFirstSearchName(name)).lastName;
  const attempts = searchNames.flatMap((searchName) => buildPersonOrgNameSearchAttempts(parseLastFirstName(searchName))).slice(0, 3);
  if (attempts.length === 0) throw new Error("Person Org by-name search received an empty normalized name");
  return { requestedLastName, attempts };
}
