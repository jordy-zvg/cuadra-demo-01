/**
 * Línea de tiempo de las operaciones para el panel, y "lo que Cuadra revisó" para el enlace de
 * aprobación. Funciones puras: solo leen filas ya cargadas. Nunca devuelven motivos crudos de una
 * falla, CLABEs, firmas ni payloads de webhooks.
 */
import { type Check, type GuardResult, OUTFLOW_RULE_IDS, outflowChecks } from "@cuadra/core";

const CHECK_STATUSES: readonly string[] = ["ok", "key", "approved", "fail", "skipped"];
const isCheck = (c: unknown): c is Check =>
  typeof c === "object" &&
  c !== null &&
  typeof (c as Check).rule_id === "string" &&
  typeof (c as Check).label === "string" &&
  CHECK_STATUSES.includes((c as Check).status);

const OUTFLOW_TYPES: readonly string[] = ["PayoutRequest", "TandaPayout", "RefundCredit"];
const RULE_IDS: readonly string[] = OUTFLOW_RULE_IDS;

const asObject = (v: unknown): Record<string, unknown> | null =>
  typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null;

/** Resultado del guard guardado en la propuesta, reducido a rule_id y efecto (sin motivos). */
function storedGuardResult(decision: unknown): GuardResult | null {
  const d = asObject(decision);
  if (!d || !Array.isArray(d.rules_failed) || typeof d.approved_by_passkey !== "boolean") return null;
  const rules_failed: GuardResult["rules_failed"] = [];
  for (const f of d.rules_failed) {
    const o = asObject(f);
    if (!o || typeof o.rule_id !== "string" || !RULE_IDS.includes(o.rule_id)) continue;
    rules_failed.push({
      rule_id: o.rule_id as GuardResult["rules_failed"][number]["rule_id"],
      effect: o.effect === "deny" ? "deny" : "require_passkey",
      reason: "",
    });
  }
  const deny = rules_failed.some((f) => f.effect === "deny");
  return {
    decision: deny ? "deny" : rules_failed.length > 0 && !d.approved_by_passkey ? "require_passkey" : "allow",
    rules_failed,
    approved_by_passkey: d.approved_by_passkey,
  };
}

/** Filas que se guardaron al planear un cobro al celular (service.planReminder). */
function storedChecks(decision: unknown): Check[] | null {
  const d = asObject(decision);
  if (!d || !Array.isArray(d.checks) || !d.checks.every(isCheck)) return null;
  return d.checks.map((c: Check) => ({ rule_id: c.rule_id, label: c.label, status: c.status }));
}

/**
 * Lo que Cuadra revisó: pago a proveedor → del resultado del guard; cobro al celular → las filas
 * guardadas. En cualquier otro caso, null.
 */
export function proposalChecks(type: string, decision: unknown, outflowHours?: readonly [number, number], status?: string): Check[] | null {
  if (type === "PayoutRequest") {
    const stored = storedGuardResult(decision);
    // Ya se firmó con la llave (queda en cola) pero el executor aún no reescribe la decisión: lo que
    // pedía llave ya está aprobado.
    const signed = stored && stored.decision === "require_passkey" && (status === "queued" || status === "executing" || status === "done");
    const r = signed ? { ...stored, approved_by_passkey: true } : stored;
    return r ? outflowChecks(r, outflowHours ? { outflow_hours: outflowHours } : {}) : null;
  }
  if (type === "SendReminder") return storedChecks(decision);
  return null;
}

export type StepKey = "received" | "checked" | "approved" | "sent" | "confirmed" | "failed" | "rejected" | "cancelled" | "done";
export interface Step {
  key: StepKey;
  label: string;
  at: string | null;
  state: "ok" | "wait" | "fail";
}
export interface Operation {
  id: string;
  type: string;
  label: string;
  /** Centavos, como texto. */
  amount: string | null;
  who: string | null;
  status: string;
  steps: Step[];
}

export interface TimelineProposal {
  id: string;
  type: string;
  status: string;
  payload: Record<string, unknown>;
  decision: unknown;
  createdAt: Date;
  updatedAt: Date;
}
export interface TimelineApproval {
  usedAt: Date | null;
}
export interface TimelineTransfer {
  status: string;
  submittedAt: Date | null;
  createdAt: Date;
  updatedAt: Date;
}
export interface TimelineNames {
  customers: ReadonlyMap<string, string>;
  payees: ReadonlyMap<string, string>;
}

const TYPE_LABELS: Readonly<Record<string, string>> = {
  PayoutRequest: "Pago a proveedor",
  SendReminder: "Cobro por CoDi",
  AddCredit: "Fiado",
  RegisterCashPayment: "Abono en efectivo",
  CreateCustomer: "Cliente nuevo",
  CreatePayee: "Proveedor nuevo",
  CreateMandate: "Permiso para pagar",
  RevokeMandate: "Quitar permiso",
  CreateTanda: "Tanda",
  TandaContribution: "Aportación de tanda",
  TandaPayout: "Pago de tanda",
  RefundCredit: "Devolución",
};

export function operationLabel(type: string, payload: Record<string, unknown>): string {
  if (type === "AddCredit" && payload.charge_now === true) return "Cobro por CoDi";
  return TYPE_LABELS[type] ?? "Operación";
}

const cents = (v: unknown): string | null =>
  typeof v === "number" && Number.isSafeInteger(v) ? String(v) : typeof v === "string" && /^-?\d+$/.test(v) ? v : null;

function operationAmount(p: TimelineProposal): string | null {
  const direct = cents(p.payload.amount_cents);
  if (direct !== null) return direct;
  if (p.type === "CreateCustomer") return cents(p.payload.credit_cents);
  if (p.type === "SendReminder") return cents(asObject(asObject(p.decision)?.planned)?.amount);
  return null;
}

function operationWho(p: TimelineProposal, names: TimelineNames): string | null {
  const str = (v: unknown) => (typeof v === "string" && v.length > 0 ? v : null);
  const customer = str(p.payload.customer_id);
  if (customer) return names.customers.get(customer) ?? null;
  const payee = str(p.payload.payee_id);
  if (payee) return names.payees.get(payee) ?? null;
  if (p.type === "CreateCustomer" || p.type === "CreateTanda") return str(p.payload.name);
  if (p.type === "CreatePayee") return str(p.payload.alias);
  return null;
}

const iso = (d: Date | null | undefined): string | null => (d ? d.toISOString() : null);

function checkedStep(p: TimelineProposal): Step | null {
  const at = iso(p.createdAt);
  if (OUTFLOW_TYPES.includes(p.type)) {
    const r = storedGuardResult(p.decision);
    if (!r) return null;
    if (r.rules_failed.some((f) => f.effect === "deny")) return { key: "checked", label: "Revisada: no pasó", at, state: "fail" };
    if (r.rules_failed.length > 0) return { key: "checked", label: "Revisada: pide tu llave", at, state: "ok" };
    const total = OUTFLOW_RULE_IDS.length;
    return { key: "checked", label: `Revisada: ${total} de ${total} bien`, at, state: "ok" };
  }
  const checks = storedChecks(p.decision);
  if (!checks) return null;
  const seen = checks.filter((c) => c.status !== "skipped");
  if (seen.some((c) => c.status === "fail")) return { key: "checked", label: "Revisada: no pasó", at, state: "fail" };
  const ok = seen.filter((c) => c.status === "ok" || c.status === "approved").length;
  return { key: "checked", label: `Revisada: ${ok} de ${seen.length} bien`, at, state: "ok" };
}

/** Pasos de una operación, del más viejo al más nuevo. */
export function buildSteps(p: TimelineProposal, approval: TimelineApproval | null, transfer: TimelineTransfer | null): Step[] {
  const steps: Step[] = [{ key: "received", label: "Recibida", at: iso(p.createdAt), state: "ok" }];
  const checked = checkedStep(p);
  if (checked) steps.push(checked);
  const d = asObject(p.decision);
  const signed = p.type === "CreateMandate" || p.type === "CreateTanda" || OUTFLOW_TYPES.includes(p.type);

  if (approval?.usedAt) steps.push({ key: "approved", label: "Aprobada con tu llave", at: iso(approval.usedAt), state: "ok" });
  else if (p.status === "awaiting_passkey" || (p.status === "pending" && signed)) {
    steps.push({ key: "approved", label: "Falta tu llave", at: null, state: "wait" });
  } else if (p.status === "pending") {
    steps.push({ key: "approved", label: "Falta que confirmes", at: null, state: "wait" });
  }

  if (d?.cancelled_by_user === true) {
    steps.push({ key: "cancelled", label: "Cancelada", at: iso(p.updatedAt), state: "fail" });
    return steps;
  }

  if (transfer) {
    if (transfer.submittedAt) steps.push({ key: "sent", label: "Enviada al banco", at: iso(transfer.submittedAt), state: "ok" });
    else if (transfer.status === "pending") steps.push({ key: "sent", label: "Enviando al banco", at: null, state: "wait" });
    if (transfer.status === "confirmed") steps.push({ key: "confirmed", label: "Confirmada", at: iso(transfer.updatedAt), state: "ok" });
    else if (transfer.status === "failed" || transfer.status === "returned") {
      steps.push({ key: "failed", label: "No se pudo", at: iso(transfer.updatedAt), state: "fail" });
    } else if (transfer.status === "sent") steps.push({ key: "confirmed", label: "Esperando al banco", at: null, state: "wait" });
    return steps;
  }

  switch (p.status) {
    case "rejected":
      steps.push({ key: "rejected", label: "No se hizo", at: iso(p.updatedAt), state: "fail" });
      break;
    case "queued":
    case "executing":
      steps.push({ key: "sent", label: OUTFLOW_TYPES.includes(p.type) ? "Enviando al banco" : "Enviando", at: null, state: "wait" });
      break;
    case "done":
      if (p.type === "SendReminder") {
        // Con error, la solicitud se creó pero no se sabe si llegó al celular.
        steps.push(
          d?.error === undefined
            ? { key: "sent", label: "Enviada al cliente", at: iso(p.updatedAt), state: "ok" }
            : { key: "sent", label: "Envío sin confirmar", at: iso(p.updatedAt), state: "wait" },
        );
      } else steps.push({ key: "done", label: "Lista", at: iso(p.updatedAt), state: "ok" });
      break;
  }
  return steps;
}

export function buildOperation(
  p: TimelineProposal,
  approval: TimelineApproval | null,
  transfer: TimelineTransfer | null,
  names: TimelineNames,
): Operation {
  return {
    id: p.id,
    type: p.type,
    label: operationLabel(p.type, p.payload),
    amount: operationAmount(p),
    who: operationWho(p, names),
    status: p.status,
    steps: buildSteps(p, approval, transfer),
  };
}
