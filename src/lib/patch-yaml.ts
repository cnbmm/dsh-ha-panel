import yaml from "js-yaml";

/**
 * Shared validation for the dsh profile patch document (cordis.patch.yml).
 *
 * Used by BOTH the PUT /api/dsh/config route (authoritative, before write)
 * and the config editor's live client-side checker so the editor can flag
 * problems as you type without waiting for a round-trip.
 *
 * Expected shape: a top-level YAML array of loader patch entries (objects
 * with at least a string `id`), or an empty array / empty document.
 */
export interface PatchYamlOk {
  ok: true;
  entries: number;
}

export interface PatchYamlErr {
  ok: false;
  error: string;
  /** 0-based line index of the failure (when the YAML parser reported one) */
  line?: number;
}

export function validatePatchYaml(content: string): PatchYamlOk | PatchYamlErr {
  let doc: unknown;
  try {
    doc = yaml.load(content, { schema: yaml.JSON_SCHEMA });
  } catch (err) {
    const msg = err instanceof Error ? err.message : "YAML 解析失败";
    const line = (err as { mark?: { line?: number } }).mark?.line;
    return {
      ok: false,
      error: line !== undefined ? `第 ${line + 1} 行附近: ${msg}` : msg,
      line,
    };
  }
  if (doc === null || doc === undefined) return { ok: true, entries: 0 };
  if (!Array.isArray(doc)) {
    return {
      ok: false,
      error:
        "顶层必须是一个 YAML 数组（patch entry 列表），例如：\n- id: llm-pi-ai\n  config: ...",
    };
  }
  for (const [i, entry] of doc.entries()) {
    if (entry !== null && typeof entry !== "object") {
      return { ok: false, error: `第 ${i + 1} 个条目必须是对象（含 id 字段）` };
    }
    const e = entry as Record<string, unknown>;
    if (typeof e?.id !== "string" || e.id.length === 0) {
      return { ok: false, error: `第 ${i + 1} 个条目缺少字符串类型的 "id" 字段` };
    }
  }
  return { ok: true, entries: doc.length };
}
