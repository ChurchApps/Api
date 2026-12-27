import { AsyncLocalStorage } from "node:async_hooks";
import { domainToASCII } from "node:url";

export const directoryLocale = "en";
const requested = new AsyncLocalStorage();
// Language selection only affects human readable search and ordering. Never
// use a request header to select account, domain or authorization keys.
export function withLanguage(header, task) {
  const options = [];
  for (const item of String(header ?? "")
    .slice(0, 512)
    .split(",")
    .slice(0, 16)) {
    const pair = /^([A-Za-z0-9-]{1,64})(?:\s*;\s*q=(0(?:\.\d{0,3})?|1(?:\.0{0,3})?))?$/i.exec(item.trim());
    if (!pair || (pair[2] !== undefined && Number(pair[2]) === 0)) continue;
    try {
      const locale = new Intl.Locale(pair[1]).baseName;
      if (Intl.Collator.supportedLocalesOf(locale, { localeMatcher: "lookup" }).length)
        options.push({ locale, q: Number(pair[2] ?? 1) });
    } catch {
      /* ignore a malformed language tag */
    }
  }
  return requested.run(options.sort((a, b) => b.q - a.q)[0]?.locale ?? directoryLocale, task);
}

function domainKey(value, singleLabel = false) {
  if (typeof value !== "string" || !value) return null;
  // Reject URL syntax and invisible characters which a host parser could discard.
  const domain = value.normalize("NFC").replace(/[。．｡]/gu, ".");
  if (
    /[^\p{L}\p{M}\p{N}.\u200c\u200d-]/u.test(domain) ||
    /\p{Default_Ignorable_Code_Point}/u.test(domain.replace(/[\u200c\u200d]/gu, ""))
  )
    return null;
  const name = singleLabel ? domain : domain.replace(/\.$/u, "");
  if (singleLabel && name.includes(".")) return null;
  // A DNS suffix keeps the URL host parser from interpreting all-numeric labels as IPv4.
  const suffix = ".invalid";
  const ascii = domainToASCII(name + suffix);
  if (!ascii.endsWith(suffix)) return null;
  const key = ascii.slice(0, -suffix.length);
  const labels = key.split(".");
  if (
    key.length > 253 ||
    (singleLabel && labels.length !== 1) ||
    !labels.every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(label))
  )
    return null;
  return key;
}

const foldMailbox = (value) => value.normalize("NFC").toLowerCase().replaceAll("ς", "σ").normalize("NFC");

export function emailKey(value) {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const separator = value.lastIndexOf("@");
  if (separator < 1) return null;
  const local = value.slice(0, separator);
  if (/\p{Default_Ignorable_Code_Point}/u.test(local)) return null;
  if (local.startsWith('"')) {
    // Keep quotes and escapes in the key because mail servers can treat local parts differently.
    if (!/^"(?:[^"\\\p{C}\p{Zl}\p{Zp}]|\\[ -~])*"$/u.test(local)) return null;
  } else if (/[^\p{L}\p{M}\p{N}\p{S}\p{P}]/u.test(local) || /[()<>,:;@\\"\[\]]|(^\.|\.\.|\.$)/u.test(local))
    return null;
  const domain = domainKey(value.slice(separator + 1));
  // The application uses case-insensitive email login. Retain accents, punctuation,
  // and compatibility distinctions to avoid aliasing different mailboxes.
  return domain === null ? null : foldMailbox(local) + "@" + domain;
}

export function emailLookupKey(value) {
  if (typeof value !== "string" || !value || !value.isWellFormed() || value.includes("\0")) return null;
  const canonical = emailKey(value);
  // A legacy mailbox can be looked up without creating an alias for a valid address.
  return canonical === null ? "legacy:" + foldMailbox(value) : "mailbox:" + canonical;
}

export function subDomainKey(value) {
  return domainKey(value, true);
}

const identities = [
  { table: "users", column: "email", key: "shared_email_key" },
  { table: "churches", column: "subDomain", key: "shared_domain_key" },
];

export const v3IdentityIndexSql = identities.map(
  ({ table, column, key }) => `CREATE UNIQUE INDEX shared_${table}_${column} ON ${table} (${key}(${column}))`,
);

export const v3IdentityValidationSql = identities.flatMap(({ table, column, key }) => [
  `CREATE TRIGGER shared_${table}_${column}_insert BEFORE INSERT ON ${table}
   WHEN NEW.${column} <> '' AND ${key}(NEW.${column}) IS NULL
   BEGIN SELECT RAISE(ABORT, 'Invalid ${table}.${column}'); END`,
  `CREATE TRIGGER shared_${table}_${column}_update BEFORE UPDATE OF ${column} ON ${table}
   WHEN NEW.${column} COLLATE BINARY IS NOT OLD.${column}
     AND NEW.${column} <> '' AND ${key}(NEW.${column}) IS NULL
   BEGIN SELECT RAISE(ABORT, 'Invalid ${table}.${column}'); END`,
]);

export const identityIndexSql = [
  "CREATE UNIQUE INDEX shared_users_email ON users (shared_email_lookup_key(email))",
  "CREATE UNIQUE INDEX shared_churches_subDomain ON churches (shared_domain_key(subDomain)) WHERE archivedDate IS NULL",
];

export const identityValidationSql = [
  ...v3IdentityValidationSql.slice(0, 3),
  `CREATE TRIGGER shared_churches_subDomain_update BEFORE UPDATE OF subDomain, archivedDate ON churches
   WHEN shared_domain_key(NEW.subDomain) IS NULL AND (
     (NEW.subDomain COLLATE BINARY IS NOT OLD.subDomain AND NEW.subDomain <> '')
     OR (OLD.archivedDate IS NOT NULL AND NEW.archivedDate IS NULL))
   BEGIN SELECT RAISE(ABORT, 'Invalid churches.subDomain'); END`,
];

const cache = new Map();
function collator(locale, usage) {
  const key = usage + "/" + locale;
  if (cache.has(key)) return cache.get(key);
  if (!Intl.Collator.supportedLocalesOf(locale).length) throw new Error("Unsupported directory locale");
  const instance = new Intl.Collator(locale, { usage, sensitivity: "base" });
  if (cache.size >= 48) cache.delete(cache.keys().next().value);
  cache.set(key, instance);
  return instance;
}

function likeTokens(pattern) {
  const tokens = [];
  let literal = "";
  let escaped = false;
  for (const part of pattern) {
    if (escaped) {
      literal += part;
      escaped = false;
    } else if (part === "\\") escaped = true;
    else if (part === "%" || part === "_") {
      if (literal) tokens.push({ literal });
      if (part !== "%" || tokens.at(-1) !== "%") tokens.push(part);
      literal = "";
    } else literal += part;
  }
  if (escaped) literal += "\\";
  if (literal) tokens.push({ literal });
  return tokens;
}

// These languages use the root order, where printable ASCII text differs only by case at base
// sensitivity. Others can equate or split letters (Lithuanian i and y, Turkish i and I).
const plainLanguage = /^(?:en|de|es|fr|it|nl|pt)(?:-(?:[A-Z]{2}|\d{3}))?$/;
const plainText = /^[ -~]*$/;
const plainCollators = new WeakMap();

function plainCollator(instance) {
  if (!plainCollators.has(instance)) {
    const { locale, collation, numeric, ignorePunctuation } = instance.resolvedOptions();
    plainCollators.set(instance, plainLanguage.test(locale) && collation === "default" && !numeric && !ignorePunctuation);
  }
  return plainCollators.get(instance);
}

// One entry per character, with "%" and "_" kept as their token so an escaped wildcard stays text.
function plainPattern(tokens) {
  if (!tokens.every((token) => typeof token === "string" || plainText.test(token.literal))) return null;
  return tokens.flatMap((token) =>
    typeof token === "string" ? [{ wildcard: token }] : Array.from(token.literal.toLowerCase(), (text) => ({ text })),
  );
}

function matchesPlain(value, pattern) {
  let offset = 0,
    index = 0,
    retryIndex = -1,
    retryOffset = 0;
  while (offset < value.length) {
    const part = pattern[index];
    if (part?.wildcard === "%") {
      retryIndex = ++index;
      retryOffset = offset;
    } else if (part && (part.wildcard === "_" || part.text === value[offset])) {
      index++;
      offset++;
    } else if (retryIndex >= 0) {
      index = retryIndex;
      offset = ++retryOffset;
    } else return false;
  }
  while (pattern[index]?.wildcard === "%") index++;
  return index === pattern.length;
}

function matchesLike(value, tokens, compare) {
  const normalized = value.normalize("NFC");
  // A single contains search needs no wildcard backtracking. Compare every
  // substring on code point boundaries so ICU can still match expansions.
  if (tokens.length === 3 && tokens[0] === "%" && tokens[2] === "%" && tokens[1].literal) {
    const needle = tokens[1].literal;
    if (normalized.includes(needle) || compare("", needle) === 0) return true;
    for (let start = 0; start < normalized.length; start += normalized.codePointAt(start) > 65535 ? 2 : 1) {
      for (let end = start; end < normalized.length;) {
        end += normalized.codePointAt(end) > 65535 ? 2 : 1;
        if (compare(normalized.slice(start, end), needle) === 0) return true;
      }
    }
    return false;
  }
  const points = Array.from(normalized);
  const memo = tokens.map(() => new Map());
  function match(index, offset) {
    if (index === tokens.length) return offset === points.length;
    if (memo[index].has(offset)) return memo[index].get(offset);
    const token = tokens[index];
    let matched = false;
    if (token === "_") matched = offset < points.length && match(index + 1, offset + 1);
    else {
      // Compare entire literal runs so the locale can match its contractions and expansions.
      let text = "";
      for (let end = offset; end <= points.length; end++) {
        if ((token === "%" || compare(text, token.literal) === 0) && match(index + 1, end)) {
          matched = true;
          break;
        }
        text += points[end] ?? "";
      }
    }
    memo[index].set(offset, matched);
    return matched;
  }
  return match(0, 0);
}

export function registerLanguage(db, { locale = directoryLocale } = {}) {
  const search = collator(locale, "search");
  db.function("shared_email_key", { deterministic: true }, emailKey);
  db.function("shared_email_lookup_key", { deterministic: true }, emailLookupKey);
  db.function("shared_domain_key", { deterministic: true }, subDomainKey);
  // Commons ranking divides counts by these maxima. Return a JS number so
  // SQLite keeps fractional scores even when both counts are integers.
  db.function("greatest", { deterministic: true }, (a, b) => (a == null || b == null ? null : Math.max(a, b)));
  // SQLite json_extract already returns unquoted scalar strings.
  db.function("json_unquote", { deterministic: true }, (value) => (value == null ? null : String(value)));
  let lastPattern;
  let tokens;
  let plain;
  db.function("shared_directory_like", (value, pattern) => {
    if (typeof value !== "string" || typeof pattern !== "string") return null;
    if (lastPattern !== pattern) {
      tokens = likeTokens(pattern);
      plain = plainPattern(tokens);
      lastPattern = pattern;
    }
    const active = requested.getStore();
    const instance = active ? collator(active, "search") : search;
    // A scan visits every row. Comparing each substring in the collator takes seconds on a large
    // directory and holds up every other search, so keep that for text that needs it.
    if (plain && plainText.test(value) && plainCollator(instance)) return Number(matchesPlain(value.toLowerCase(), plain));
    return Number(matchesLike(value, tokens, instance.compare));
  });
}

const sameRows = (rows) => rows;

function sortRows(rows, fields, locale) {
  const { compare } = collator(locale, "sort");
  return rows.sort((a, b) => {
    for (const field of fields) {
      if (a[field] === b[field]) continue;
      if (a[field] === null) return -1;
      if (b[field] === null) return 1;
      const result = compare(a[field], b[field]);
      if (result) return result;
    }
    return a.id < b.id ? -1 : Number(a.id > b.id);
  });
}

export function currentLanguage() {
  return requested.getStore() ?? directoryLocale;
}
export function adaptDirectorySql(sql, params, locale = currentLanguage()) {
  // Only the single-table UserRepo and ChurchRepo SELECTs use these comparisons.
  const table = /^select [^()]+? from [`"](users|churches)[`"](?=\s+(?:where|order by)\b|$)/iu
    .exec(sql)?.[1]
    ?.toLowerCase();
  if (!table) return { sql, params, finish: sameRows };

  const { column, key } = table === "users"
    ? { column: "email", key: "shared_email_lookup_key" }
    : { column: "subDomain", key: "shared_domain_key" };
  const equality = new RegExp(`([\x60"]${column}[\x60"])\\s*=\\s*\\?`, "giu");
  sql = sql.replace(equality, (_, identifier) => `${key}(${identifier}) = ${key}(?)`);
  const searchable = table === "users" ? "email|firstName|lastName" : "name";
  const like = new RegExp(`([\x60"](?:${searchable})[\x60"])\\s+like\\s+\\?`, "giu");
  sql = sql.replace(like, (_, identifier) => `shared_directory_like(${identifier}, ?)`);

  // node:sqlite has no custom collations. Sort these result sets before applying
  // the repository's limit so the first page reflects the requested locale.
  const order = table === "users" ? '[`"]lastName[`"],\\s*[`"]firstName[`"]' : '[`"]name[`"]';
  const sorting = new RegExp(`\\s+order by ${order}(?:\\s+limit (\\?|\\d+))?$`, "iu").exec(sql);
  if (!sorting) return { sql, params, finish: sameRows };
  const fields = table === "users" ? ["lastName", "firstName"] : ["name"];
  const limit = sorting[1] === "?" ? Number(params.at(-1)) : sorting[1] === undefined ? Infinity : Number(sorting[1]);
  return {
    sql: sql.slice(0, sorting.index),
    params: sorting[1] === "?" ? params.slice(0, -1) : params,
    finish: (rows) => sortRows(rows, fields, locale).slice(0, limit),
  };
}
