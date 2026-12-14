import type { Check, CheckStatus } from "./guard/checks.js";
import type { ReminderDecision } from "./reminder-policy.js";

export const REMINDER_RULE_IDS = ["P01", "P02", "P03", "P04", "P05", "P06"] as const;
export const RESEND_RULE_IDS = ["P07", "P08"] as const;

export const REMINDER_CHECK_LABELS: Readonly<Record<string, string>> = {
  P01: "El cliente tiene saldo pendiente",
  P02: "El cobro es igual a lo que debe",
  P03: "No se le cobró hace poco",
  P04: "Dentro del horario de cobros",
  P05: "El cliente aceptó recibir mensajes",
  P06: "Mensaje con plantilla aprobada",
  P07: "La solicitud anterior venció sin pago",
  P08: "Quedan reenvíos disponibles",
};

/**
 * Filas de lo que se revisó para un cobro al celular (P01..P06). Con `resend` (reenvío de una
 * solicitud CoDi vencida) el estado sale de esa decisión, se agregan P07 y P08, y P03 no aplica (un
 * reenvío no es un recordatorio nuevo). `skipped`: reglas que no aplican (p. ej. P05 en una tienda
 * simulada) o que no se llegaron a revisar; una regla que falló se muestra como falla aunque esté ahí.
 */
export function reminderChecks(d: ReminderDecision, opts: { resend?: ReminderDecision; skipped?: readonly string[] } = {}): Check[] {
  const decision = opts.resend ?? d;
  const failed = new Set(decision.rules_failed.map((f) => f.rule_id));
  const skipped = new Set(opts.skipped ?? []);
  if (opts.resend) skipped.add("P03");
  const ids: readonly string[] = opts.resend ? [...REMINDER_RULE_IDS, ...RESEND_RULE_IDS] : REMINDER_RULE_IDS;
  return ids.map((id) => {
    const status: CheckStatus = failed.has(id) ? "fail" : skipped.has(id) ? "skipped" : "ok";
    return { rule_id: id, label: REMINDER_CHECK_LABELS[id]!, status };
  });
}
