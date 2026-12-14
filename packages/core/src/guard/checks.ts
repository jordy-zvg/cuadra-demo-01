import { isAllDay, isValidHourRange } from "../time.js";
import type { GuardResult, RuleId } from "./index.js";

/**
 * Lo que Cuadra revisó, en filas para mostrar a quien aprueba. Solo lectura: se arma a partir del
 * resultado del guard (o de la política de recordatorios) y nunca decide nada.
 * - ok: la regla se cumplió.
 * - passkey: la regla pide aprobar con la llave (passkey).
 * - approved: pedía la llave y ya se aprobó con ella.
 * - fail: la regla bloquea la operación.
 * - skipped: no se revisó (el guard se detuvo antes) o no aplica.
 */
export type CheckStatus = "ok" | "key" | "approved" | "fail" | "skipped";

export interface Check {
  rule_id: string;
  /** Texto fijo en español (≤ 40 caracteres); nunca montos, CLABEs, topes ni nombres. */
  label: string;
  status: CheckStatus;
}

export const OUTFLOW_RULE_IDS: readonly RuleId[] = [
  "R01", "R02", "R03", "R04", "R05", "R06", "R07", "R08", "R09", "R10", "R11", "R12",
];

export const OUTFLOW_CHECK_LABELS: Readonly<Record<RuleId, string>> = {
  R01: "La instrucción es válida",
  R02: "Lo pide el dueño, con su teléfono",
  R03: "Proveedor autorizado y cuenta válida",
  R04: "Proveedor con más de un día de alta",
  R05: "Hay un permiso que cubre este pago",
  R06: "Dentro del tope por pago",
  R07: "Dentro del tope del periodo y del día",
  R08: "Hay saldo y las cuentas cuadran",
  R09: "No es un pago repetido",
  R10: "En horario y sin exceso de pagos",
  R11: "La orden viene de ti, no de una foto",
  R12: "Sin alertas de riesgo",
};

/** R10 cuando el horario es todo el día (OUTFLOW_HOURS=0-24, solo demo): no se afirma "en horario". */
export const OUTFLOW_R10_ALL_DAY_LABEL = "Sin exceso de pagos por hora";

/** Reglas que el guard no llega a evaluar cuando falla otra (ver evaluateOutflow). */
function skippedRules(failed: ReadonlySet<string>): Set<RuleId> {
  const s = new Set<RuleId>();
  if (failed.has("R01")) {
    // Con R01 el guard sale temprano: de R11 solo revisa datos bancarios, no la procedencia.
    for (const id of OUTFLOW_RULE_IDS) if (id !== "R12") s.add(id);
  }
  if (failed.has("R03")) s.add("R04");
  if (failed.has("R05")) {
    s.add("R06");
    // R07 tiene una parte que no depende del permiso (tope diario): si falló, se muestra.
    s.add("R07");
  }
  return s;
}

/**
 * Una fila por regla R01..R12, en orden. Si una regla aparece en rules_failed, su estado sale de ahí
 * (deny gana sobre passkey); si no, "skipped" donde el guard no llega, y "ok" en lo demás.
 */
export function outflowChecks(r: GuardResult, opts: { outflow_hours?: readonly [number, number] } = {}): Check[] {
  const failedIds = new Set(r.rules_failed.map((f) => f.rule_id));
  const skipped = skippedRules(failedIds);
  const h = opts.outflow_hours;
  const allDay = h !== undefined && isValidHourRange(h) && isAllDay(h);
  return OUTFLOW_RULE_IDS.map((id) => {
    const label = id === "R10" && allDay ? OUTFLOW_R10_ALL_DAY_LABEL : OUTFLOW_CHECK_LABELS[id];
    const mine = r.rules_failed.filter((f) => f.rule_id === id);
    let status: CheckStatus;
    if (mine.some((f) => f.effect === "deny")) status = "fail";
    else if (mine.length > 0) status = r.approved_by_passkey ? "approved" : "key";
    else status = skipped.has(id) ? "skipped" : "ok";
    return { rule_id: id, label, status };
  });
}
