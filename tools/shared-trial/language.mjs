import { domainToASCII } from "node:url";

export const directoryLocale = "en";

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

export function emailKey(value) {
  if (typeof value !== "string" || !value.isWellFormed()) return null;
  const separator = value.lastIndexOf("@");
  if (separator < 1) return null;
  const local = value.slice(0, separator);
  if (/\p{Default_Ignorable_Code_Point}/u.test(local)) return null;
  if (local.startsWith('"')) {
    // Keep quotes and escapes in the key because mail servers can treat local parts differently.
    if (!/^"(?:[^"\\\p{C}\p{Zl}\p{Zp}]|\\[ -~])*"$/u.test(local)) return null;
  } else if (
    /[^\p{L}\p{M}\p{N}\p{S}\p{P}]/u.test(local) ||
    /[()<>,:;@\\"\[\]]|(^\.|\.\.|\.$)/u.test(local)
  )
    return null;
  const domain = domainKey(value.slice(separator + 1));
  // The application uses case-insensitive email login. Retain accents, punctuation,
  // and compatibility distinctions to avoid aliasing different mailboxes.
  const mailbox = local.normalize("NFC").toLowerCase().replaceAll("ς", "σ").normalize("NFC");
  return domain === null ? null : mailbox + "@" + domain;
}

export function subDomainKey(value) {
  return domainKey(value, true);
}

const identities = [
  { table: "users", column: "email", key: "shared_email_key" },
  { table: "churches", column: "subDomain", key: "shared_domain_key" },
];

export const identityIndexSql = identities.map(
  ({ table, column, key }) => `CREATE UNIQUE INDEX shared_${table}_${column} ON ${table} (${key}(${column}))`,
);

export const identityValidationSql = identities.flatMap(({ table, column, key }) => [
  `CREATE TRIGGER shared_${table}_${column}_insert BEFORE INSERT ON ${table}
   WHEN NEW.${column} <> '' AND ${key}(NEW.${column}) IS NULL
   BEGIN SELECT RAISE(ABORT, 'Invalid ${table}.${column}'); END`,
  `CREATE TRIGGER shared_${table}_${column}_update BEFORE UPDATE OF ${column} ON ${table}
   WHEN NEW.${column} COLLATE BINARY IS NOT OLD.${column}
     AND NEW.${column} <> '' AND ${key}(NEW.${column}) IS NULL
   BEGIN SELECT RAISE(ABORT, 'Invalid ${table}.${column}'); END`,
]);

function collator(locale, usage) {
  if (!Intl.Collator.supportedLocalesOf(locale).length) throw new Error("Unsupported directory locale");
  return new Intl.Collator(locale, { usage, sensitivity: "base" });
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

function matchesLike(value, tokens, compare) {
  const points = Array.from(value.normalize("NFC"));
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
  db.function("shared_domain_key", { deterministic: true }, subDomainKey);
  let lastPattern;
  let tokens;
  db.function("shared_directory_like", { deterministic: true }, (value, pattern) => {
    if (typeof value !== "string" || typeof pattern !== "string") return null;
    if (lastPattern !== pattern) {
      tokens = likeTokens(pattern);
      lastPattern = pattern;
    }
    return Number(matchesLike(value, tokens, search.compare));
  });
}

const sameRows = (rows) => rows;
const orderCollators = new Map();
function sortRows(rows, fields, locale) {
  if (!orderCollators.has(locale)) orderCollators.set(locale, collator(locale, "sort"));
  const { compare } = orderCollators.get(locale);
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

export function adaptDirectorySql(sql, params, locale = directoryLocale) {
  // Only the single-table UserRepo and ChurchRepo SELECTs use these comparisons.
  const table = /^select [^()]+? from [`"](users|churches)[`"](?=\s+(?:where|order by)\b|$)/iu
    .exec(sql)?.[1]
    ?.toLowerCase();
  if (!table) return { sql, params, finish: sameRows };

  const { column, key } = identities.find((identity) => identity.table === table);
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
