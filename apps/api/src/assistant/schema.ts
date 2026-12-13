// The tools' inputs are written once, in zod: checked with it, and described to the assistant as
// JSON Schema from it. Only the pieces the tools use are translated.
import type { ZodTypeAny } from "zod";

type Json = Record<string, unknown>;

export function jsonSchema(s: ZodTypeAny): Json {
  const def = s._def as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
  const described = (o: Json): Json => (def.description ? { ...o, description: def.description } : o);
  switch (def.typeName) {
    case "ZodOptional":
    case "ZodNullable":
      return { ...jsonSchema(def.innerType), ...(def.description ? { description: def.description } : {}) };
    case "ZodDefault":
      return { ...jsonSchema(def.innerType), default: def.defaultValue(), ...(def.description ? { description: def.description } : {}) };
    case "ZodEffects":
      return { ...jsonSchema(def.schema), ...(def.description ? { description: def.description } : {}) };
    case "ZodString": {
      const o: Json = { type: "string" };
      for (const c of def.checks as { kind: string; value?: number; regex?: RegExp }[]) {
        if (c.kind === "max") o.maxLength = c.value;
        if (c.kind === "min") o.minLength = c.value;
        if (c.kind === "uuid") o.format = "uuid";
        if (c.kind === "regex" && c.regex) o.pattern = c.regex.source;
      }
      return described(o);
    }
    case "ZodNumber": {
      const o: Json = { type: "number" };
      for (const c of def.checks as { kind: string; value?: number; inclusive?: boolean }[]) {
        if (c.kind === "int") o.type = "integer";
        if (c.kind === "min") o[c.inclusive ? "minimum" : "exclusiveMinimum"] = c.value;
        if (c.kind === "max") o[c.inclusive ? "maximum" : "exclusiveMaximum"] = c.value;
      }
      return described(o);
    }
    case "ZodBoolean":
      return described({ type: "boolean" });
    case "ZodEnum":
      return described({ type: "string", enum: def.values });
    case "ZodLiteral":
      return described({ const: def.value });
    case "ZodArray": {
      const o: Json = { type: "array", items: jsonSchema(def.type) };
      if (def.minLength) o.minItems = def.minLength.value;
      if (def.maxLength) o.maxItems = def.maxLength.value;
      return described(o);
    }
    case "ZodObject": {
      const shape = def.shape() as Record<string, ZodTypeAny>;
      const required = Object.entries(shape).filter(([, v]) => !v.isOptional()).map(([k]) => k);
      return described({
        type: "object",
        properties: Object.fromEntries(Object.entries(shape).map(([k, v]) => [k, jsonSchema(v)])),
        ...(required.length ? { required } : {}),
        additionalProperties: false,
      });
    }
    default:
      throw new Error(`jsonSchema: ${def.typeName} is not supported`);
  }
}
