/**
 * Chroma-style metadata filters.
 *
 * The database's `search_memory` / `search_memory_text` functions evaluate filters server
 * side. Plain table reads (`get_documents`) cannot call those functions, so this module
 * also translates the same filter language into PostgREST query syntax.
 *
 * Supported: equality `{"k": v}`, `$eq`, `$ne`, `$gt`, `$gte`, `$lt`, `$lte`, `$in`, `$nin`,
 * `$and`, `$or`. Values are strings, numbers or booleans.
 */
export class MetadataFilterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "MetadataFilterError";
  }
}

export type Scalar = string | number | boolean;
export type MetadataFilter = Record<string, unknown>;

const RANGE_OPS = { $gt: "gt", $gte: "gte", $lt: "lt", $lte: "lte" } as const;
const SIMPLE_KEY = /^[A-Za-z0-9_]+$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isScalar(value: unknown): value is Scalar {
  return (
    typeof value === "string" ||
    typeof value === "boolean" ||
    (typeof value === "number" && Number.isFinite(value))
  );
}

function requireScalar(value: unknown, where: string): Scalar {
  if (!isScalar(value)) {
    throw new MetadataFilterError(`${where} must be a string, number or boolean`);
  }
  return value;
}

/** Throws MetadataFilterError with an actionable message when the filter is malformed. */
export function validateMetadataFilter(filter: unknown): asserts filter is MetadataFilter {
  if (!isPlainObject(filter)) {
    throw new MetadataFilterError("metadata_filter must be a JSON object");
  }
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or") {
      if (!Array.isArray(value) || value.length === 0) {
        throw new MetadataFilterError(`${key} must be a non-empty array of filter objects`);
      }
      value.forEach((child) => validateMetadataFilter(child));
    } else if (key.startsWith("$")) {
      throw new MetadataFilterError(`unsupported top-level operator ${key}; use $and or $or`);
    } else if (isPlainObject(value)) {
      const ops = Object.entries(value);
      if (ops.length === 0) throw new MetadataFilterError(`filter for "${key}" has no operators`);
      for (const [op, operand] of ops) {
        if (op === "$in" || op === "$nin") {
          if (!Array.isArray(operand) || operand.length === 0) {
            throw new MetadataFilterError(`${op} on "${key}" must be a non-empty array`);
          }
          operand.forEach((item) => requireScalar(item, `${op} items on "${key}"`));
        } else if (op === "$eq" || op === "$ne") {
          requireScalar(operand, `${op} on "${key}"`);
        } else if (op in RANGE_OPS) {
          if (typeof operand !== "number" && typeof operand !== "string") {
            throw new MetadataFilterError(`${op} on "${key}" must be a number or string`);
          }
          if (typeof operand === "number" && !Number.isFinite(operand)) {
            throw new MetadataFilterError(`${op} on "${key}" must be finite`);
          }
          if (!SIMPLE_KEY.test(key)) {
            throw new MetadataFilterError(
              `range operators support metadata keys made of letters, digits and underscores only ("${key}")`
            );
          }
        } else {
          throw new MetadataFilterError(
            `unsupported operator ${op} on "${key}"; supported: $eq $ne $gt $gte $lt $lte $in $nin`
          );
        }
      }
    } else {
      requireScalar(value, `value for "${key}"`);
    }
  }
}

function quote(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function containsLeaf(key: string, value: Scalar, negate = false): string {
  return `metadata.${negate ? "not." : ""}cs.${quote(JSON.stringify({ [key]: value }))}`;
}

function rangeLeaf(key: string, op: keyof typeof RANGE_OPS, operand: number | string): string {
  // Numbers compare as jsonb numbers; strings (e.g. ISO timestamps) compare as text.
  return typeof operand === "number"
    ? `metadata->${key}.${RANGE_OPS[op]}.${operand}`
    : `metadata->>${key}.${RANGE_OPS[op]}.${quote(operand)}`;
}

function translate(filter: MetadataFilter): string[] {
  const parts: string[] = [];
  for (const [key, value] of Object.entries(filter)) {
    if (key === "$and" || key === "$or") {
      const children = (value as MetadataFilter[])
        .map((child) => translate(child))
        .map((leaves) => (leaves.length === 1 ? leaves[0] : `and(${leaves.join(",")})`));
      parts.push(`${key === "$and" ? "and" : "or"}(${children.join(",")})`);
    } else if (isPlainObject(value)) {
      for (const [op, operand] of Object.entries(value)) {
        if (op === "$eq") parts.push(containsLeaf(key, operand as Scalar));
        else if (op === "$ne") parts.push(containsLeaf(key, operand as Scalar, true));
        else if (op === "$in") {
          parts.push(`or(${(operand as Scalar[]).map((item) => containsLeaf(key, item)).join(",")})`);
        } else if (op === "$nin") {
          parts.push(`and(${(operand as Scalar[]).map((item) => containsLeaf(key, item, true)).join(",")})`);
        } else {
          parts.push(rangeLeaf(key, op as keyof typeof RANGE_OPS, operand as number | string));
        }
      }
    } else {
      parts.push(containsLeaf(key, value as Scalar));
    }
  }
  return parts;
}

/** PostgREST `and=(...)` parameter value for a validated filter, or undefined for an empty filter. */
export function metadataFilterToPostgrest(filter: MetadataFilter | undefined): string | undefined {
  if (filter === undefined) return undefined;
  validateMetadataFilter(filter);
  const parts = translate(filter);
  return parts.length === 0 ? undefined : `(${parts.join(",")})`;
}
