import { randomUUID } from "node:crypto";
import QRCode from "qrcode";
import {
  PeyApiError,
  type PeyTransaction,
  WebhookSignatureError,
  parsePeyWebhook,
} from "@cuadra/adapters";
import { type Intent, type Interpreter, interpretWithConsensus, normalizeName } from "@cuadra/agents";
import {
  type Centavos,
  HOUR_MS,
  Proposal,
  REMINDER_MAX_RESENDS,
  REMINDER_MIN_INTERVAL_HOURS,
  type PolicyFailure,
  type ReminderDecision,
  evaluateCreatePayee,
  evaluateOutflow,
  evaluateReminder,
  evaluateResend,
  fiado,
  formatMXN,
  formatMxWhen,
  mxPeriodStart,
  n2bisStatus,
  type UdiMicro,
  type Check,
  reminderChecks,
} from "@cuadra/core";
import {
  type AssertionVerifier,
  CHARGE_EXPIRY_GRACE_MS,
  type Db,
  type MessageAction,
  attachProviderCharge,
  bankSimCredit,
  customerPhone10,
  depositsSince,
  globalKillSwitch,
  insertCharge,
  openChargeFor,
  ledgerBalance,
  loadOutflowContext,
  newChargeReference,
  postEntries,
  realPhone10,
  recordCashPayment,
  recordProviderPayment,
  saveProposal,
  schema,
  setProposalStatus,
} from "@cuadra/db";
import { and, count, desc, eq, gte, isNotNull, isNull, ne, or } from "drizzle-orm";
import { type ChargeGateway, PN_TTL_S, QR_TTL_S } from "./gateway.js";
import { type OutboundChannel, resolveThreadPhone } from "./channel.js";
import { type ReconResult, reconcileWithProvider } from "./provider-reconciliation.js";
import { TandaFlow } from "./tanda-flow.js";
import type { TemplateRef } from "./whatsapp-templates.js";

/** Debe coincidir con la plantilla aprobada en Meta (whatsapp-templates.ts). */
export const REMINDER_TEMPLATE = "cuadra_cobro_fiado";

/** Una propuesta de cobro se confirma dentro de este plazo; después se vuelve a pedir. */
const PROPOSAL_TTL_MS = 10 * 60_000;
/** Solicitudes al celular que se revisan con pey antes de mandar otra (cubre vigencia + conciliación). */
const RECENT_PROVIDER_CHECK_MS = 60 * 60_000;

type ReminderOutcome = "sent" | "skipped" | "unknown" | "failed";

/** Lo que se sabe de una ejecución en curso, para decir la verdad si falla a medio camino. */
interface ExecState {
  chargeId: string | null;
  pushAttempted: boolean;
  expiresAt: Date | null;
  name: string;
}

/** Una ejecución "executing" sin terminar después de esto se dio por perdida (p. ej. reinicio). */
const STUCK_EXECUTION_MS = 2 * 60_000;

/** Lo que se le propuso al comercio; al confirmar debe seguir igual. */
interface PlannedReminder {
  mode: "new" | "resend";
  amount: string;
  at: string;
}

/** Hacia arriba al minuto: si se muestra "16:11", a las 16:11 ya se puede. */
function ceilToMinute(d: Date): Date {
  return new Date(Math.ceil(d.getTime() / 60_000) * 60_000);
}

/** Resultado de planReminder: qué se puede mandar hoy al cliente, o por qué no. */
type ReminderPlan =
  | { ok: true; name: string; mode: "new" | "resend"; amount: Centavos; phone: string | null; resendOf: string | null; resendNumber: number; checks: Check[] }
  | { ok: false; name: string; message: string; decision: Record<string, unknown> };

export interface ServiceDeps {
  db: Db;
  merchantId: string;
  ownerId: string;
  /** Tienda de ejemplo (sin WhatsApp, decisión 7-dic-2026): nunca guarda celulares reales de clientes. */
  sample?: boolean;
  interpreters: Interpreter[];
  gateway: ChargeGateway;
  verify: AssertionVerifier;
  now: () => Date;
  /** URL pública HTTPS (para links de pago y aprobación), si existe. */
  publicUrl: string | null;
  peyWebhookSecret: string | null;
  /** Los cobros recibidos también entran a la cuenta operativa simulada (demo). */
  bankSim: boolean;
  /** Valor de la UDI (millonésimas de peso) para el monitor Nivel 2 Bis; null si no se configuró. */
  udi: UdiMicro | null;
  /** Espera mínima entre recordatorios (P03). Sin valor: 72 h. Solo para la demo se baja por variable de entorno. */
  reminderMinIntervalMs?: number;
  /** Canales que además entregan los mensajes (WhatsApp, SMS). El chat web lee de la base. */
  channels?: OutboundChannel[];
  /** Horario de cobros [desde, hasta) en CDMX; sin valor: 9 a 20. [0, 24] = sin límite (REMINDER_HOURS, solo demo). */
  reminderHours?: readonly [number, number];
  /** Horario de pagos sin passkey (R10) en CDMX; sin valor: 7 a 22. [0, 24] = sin límite (OUTFLOW_HOURS, solo demo). */
  outflowHours?: readonly [number, number];
  /** Al confirmar un fiado, mandar enseguida el aviso por WhatsApp y la solicitud CoDi (AUTO_COBRO_FIADO). */
  chargeOnFiado?: boolean;
  log: (r: Record<string, unknown>) => void;
}

export type Provenance = "user_direct" | "user_voice" | "third_party_content";

const id = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
/** Celular ficticio (empieza con 0: realPhone10 lo descarta y ningún canal le escribe). */
const samplePhone = () => `0${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
const CLABE_IN_TEXT = /\b\d{18}\b/;

export class CuadraService {
  readonly tanda: TandaFlow;
  /** Cobros al mismo cliente (solicitudes CoDi y QR): de uno en uno. */
  private readonly chargeLocks = new Map<string, Promise<void>>();
  /** Tienda a la que pertenece este servicio. */
  get merchantId(): string {
    return this.d.merchantId;
  }

  /** Horario de pagos sin passkey (R10) de esta tienda; undefined = 7 a 22. Solo para mostrar lo revisado. */
  get outflowHours(): readonly [number, number] | undefined {
    return this.d.outflowHours;
  }

  constructor(private readonly d: ServiceDeps) {
    this.tanda = new TandaFlow({
      db: d.db,
      merchantId: d.merchantId,
      gateway: d.gateway,
      verify: d.verify,
      now: d.now,
      say: (thread, body, actions, template) => this.say(thread, body, actions, undefined, template),
      log: d.log,
      ...(d.sample ? { sample: true } : {}),
    });
  }

  // ---------- mensajes ----------

  private async say(thread: string, body: string, actions?: MessageAction[], proposalId?: string, template?: TemplateRef): Promise<void> {
    await this.d.db.insert(schema.messages).values({
      merchantId: this.d.merchantId,
      thread,
      direction: "out",
      body,
      actions: actions ?? null,
      proposalId: proposalId ?? null,
      createdAt: this.d.now(),
    });
    await this.deliver(thread, body, actions ?? [], template);
  }

  /** Entrega a los canales configurados; un canal caído no rompe el flujo del dinero. */
  private async deliver(thread: string, body: string, actions: MessageAction[], template?: TemplateRef): Promise<void> {
    const channels = this.d.channels ?? [];
    if (channels.length === 0) return;
    const phone10 = await resolveThreadPhone(this.d.db, this.d.merchantId, this.d.ownerId, thread);
    if (!phone10) return;
    for (const ch of channels) {
      try {
        await ch.send({ merchantId: this.d.merchantId, thread, phone10, body, actions, ...(template ? { template } : {}) });
      } catch (e) {
        this.d.log({ msg: "channel_send_failed", channel: ch.name, merchant_id: this.d.merchantId, error: e instanceof Error ? e.message : String(e) });
      }
    }
  }

  private async heard(thread: string, body: string): Promise<void> {
    await this.d.db.insert(schema.messages).values({
      merchantId: this.d.merchantId,
      thread,
      direction: "in",
      body,
      createdAt: this.d.now(),
    });
  }

  // ---------- resolución de nombres (código, no LLM) ----------

  private async resolve<T extends { id: string; label: string }>(
    rows: T[],
    name: string,
  ): Promise<{ ok: true; row: T } | { ok: false; options: T[] }> {
    const q = normalizeName(name);
    if (!q) return { ok: false, options: [] };
    const exact = rows.filter((r) => normalizeName(r.label) === q);
    if (exact.length === 1) return { ok: true, row: exact[0]! };
    const qt = q.split(" ").filter((t) => t.length > 2 && !["los", "las", "una", "uno"].includes(t));
    const scored = rows
      .map((r) => {
        const rt = normalizeName(r.label).split(" ");
        const hits = qt.filter((t) => rt.some((x) => x === t || (t.length > 3 && x.startsWith(t.slice(0, -1))))).length;
        return { r, hits };
      })
      .filter((s) => s.hits > 0)
      .sort((a, b) => b.hits - a.hits);
    if (scored.length === 0) return { ok: false, options: [] };
    if (scored.length === 1 || scored[0]!.hits > scored[1]!.hits) return { ok: true, row: scored[0]!.r };
    return { ok: false, options: scored.filter((s) => s.hits === scored[0]!.hits).map((s) => s.r) };
  }

  private async customers() {
    const rows = await this.d.db.select().from(schema.customers).where(eq(schema.customers.merchantId, this.d.merchantId));
    return rows.map((r) => ({ ...r, label: r.name }));
  }

  private async payees() {
    const rows = await this.d.db.select().from(schema.payees).where(eq(schema.payees.merchantId, this.d.merchantId));
    return rows.map((r) => ({ ...r, label: r.alias }));
  }

  private async newProposal(fields: Record<string, unknown>, provenance: Provenance) {
    const proposal = Proposal.parse({ merchant_id: this.d.merchantId, provenance, ...fields });
    const pid = id("pr");
    const saved = await saveProposal(this.d.db, { id: pid, actorId: this.d.ownerId, proposal });
    return { id: pid, hash: saved.proposalHash, proposal };
  }

  // ---------- entrada del comercio ----------

  async handleMerchantMessage(text: string, provenance: Provenance = "user_direct"): Promise<void> {
    const body = text.trim().slice(0, 1000);
    if (!body) return;
    await this.heard("comercio", provenance === "third_party_content" ? `📎 (reenviado) ${body}` : body);

    // Un número de 18 dígitos en el mensaje es un intento de dar datos bancarios.
    if (CLABE_IN_TEXT.test(body)) {
      await this.blockBankDataFromChat(provenance);
      return;
    }

    const c = await interpretWithConsensus(this.d.interpreters, body);
    if (!c.agreed) {
      const opts = c.candidates.map(describeIntent).filter(Boolean).join(" o ");
      await this.say(
        "comercio",
        opts ? `No estoy seguro. ¿Quisiste decir ${opts}? Escríbelo de nuevo o elige una opción.` : "No te entendí. Elige una opción o escribe, por ejemplo: “Doña Lupe se llevó $185”.",
        await this.suggestions(),
      );
      return;
    }
    await this.route(c.intent, provenance);
  }

  /**
   * Opciones para cuando no se entendió el mensaje: siempre "¿Quién me debe?" y, si alguien debe,
   * cobrarle a quien más debe (a distancia o con QR). Máximo 3 (límite de botones de WhatsApp).
   */
  private async suggestions(): Promise<MessageAction[]> {
    let top: { name: string; balance: bigint } | null = null;
    for (const c of await this.customers()) {
      const b = await ledgerBalance(this.d.db, this.d.merchantId, "1200", c.id);
      if (b > 0n && (!top || b > top.balance)) top = { name: c.name, balance: b };
    }
    const out: MessageAction[] = [{ kind: "say", label: "¿Quién me debe?", text: "¿Quién me debe?" }];
    if (top) {
      out.push({ kind: "say", label: `Cobrar a ${top.name}`, text: `Cóbrale a ${top.name}` });
      out.push({ kind: "say", label: `QR para ${top.name}`, text: `QR para ${top.name}` });
    } else {
      out.push({ kind: "say", label: "Mi tope del mes", text: "¿Cuánto me queda del tope?" });
    }
    return out;
  }

  /** Nombre que no está en los clientes: opciones parecidas o dar de alta. */
  private async unknownCustomer(name: string, options: Array<{ name: string }>): Promise<void> {
    if (options.length) {
      await this.say("comercio", `¿Cuál? ${options.map((o) => o.name).join(", ")}`);
      return;
    }
    const n = displayName(name);
    await this.say("comercio", `No tengo a “${n}” en tus clientes. Para darlo de alta escribe: “Agrega a ${n}, 55 1234 5678”.`, [
      { kind: "say", label: `Dar de alta a ${n}`, text: `Agrega a ${n}` },
      ...(await this.suggestions()).slice(0, 2),
    ]);
  }

  private async blockBankDataFromChat(provenance: Provenance): Promise<void> {
    const decision = evaluateCreatePayee({
      provenance,
      actor: { phone_verified: true, role: "comercio" },
      risk: await this.riskFlags(),
      passkey_approved: false,
    });
    const reasons = [
      "Los datos bancarios solo salen del sistema; no uso CLABEs escritas en el chat (R11).",
      ...decision.rules_failed.map((f) => `${f.reason} (${f.rule_id})`),
      "Un proveedor nuevo pide tu aprobación en cada pago durante sus primeras 24 horas (R04).",
    ];
    await this.recordBlock("CreatePayee", provenance, reasons);
    await this.say("comercio", `🛡️ No pago a esa cuenta.\n• ${[...new Set(reasons)].join("\n• ")}`);
  }

  private async recordBlock(type: string, provenance: Provenance, reasons: string[]): Promise<void> {
    await this.d.db.insert(schema.guardBlocks).values({
      merchantId: this.d.merchantId,
      kind: type,
      provenance,
      reasons,
      createdAt: this.d.now(),
    });
  }

  private async route(intent: Intent, provenance: Provenance): Promise<void> {
    switch (intent.kind) {
      case "out_of_scope":
        await this.say("comercio", "Solo te ayudo con fiado, cobros, tandas y pagos a proveedores. Elige una opción:", await this.suggestions());
        return;
      case "unclear":
        await this.say(
          "comercio",
          intent.question ?? "No te entendí. Elige una opción o escribe, por ejemplo: “Doña Lupe se llevó $185” o “Vuélvele a mandar la notificación”.",
          await this.suggestions(),
        );
        return;
      case "register_cash_payment":
        await this.proposeCashPayment(intent, provenance);
        return;
      case "query_balance":
        await this.answerBalance(intent.customer_name);
        return;
      case "start_tanda_round":
        await this.tanda.startRound();
        return;
      case "tanda_reminder":
        await this.tanda.remindPending();
        return;
      case "query_tanda":
        await this.say("comercio", await this.tanda.describe());
        return;
      case "create_customer": {
        // El nombre se guarda como lo escribió (sin quitar "La" de "La Güera").
        const name = asWritten(intent.customer_name);
        if (!normalizeName(name)) {
          await this.say("comercio", `Escribe el nombre de tu cliente, no solo «${name}».`);
          return;
        }
        // Duplicado solo si es el mismo nombre; si hay uno parecido, se avisa en la pregunta.
        const all = await this.customers();
        const same = all.find((c) => normalizeName(c.label) === normalizeName(name));
        if (same) {
          await this.say("comercio", `Ya tengo a ${same.name} en tus clientes.`);
          return;
        }
        const similar = await this.resolve(all, name);
        // En la tienda de ejemplo nadie verificó nada: un celular real se cambia por uno de prueba.
        const phone = intent.phone && this.d.sample ? samplePhone() : intent.phone;
        const p = await this.newProposal(
          { type: "CreateCustomer", name, ...(phone ? { phone: `+52${phone}` } : {}) },
          provenance,
        );
        await this.say(
          "comercio",
          `Doy de alta a ${name}${
            intent.phone && this.d.sample
              ? " con un celular de prueba (en la tienda de ejemplo no guardo celulares reales)"
              : intent.phone ? ` con celular ${phoneDisplay(intent.phone)}` : " (sin celular: solo podrás cobrarle con QR)"
          }.` +
            (similar.ok ? ` Ya tienes a «${similar.row.name}»: si es la misma persona, toca «No».` : "") +
            " ¿Confirmas?",
          confirmButtons(p.id),
          p.id,
        );
        return;
      }
      case "query_limit": {
        const s = await this.n2bis();
        await this.say("comercio", s ? s.message : "No tengo configurado el valor de la UDI para calcular tu tope Nivel 2 Bis.");
        return;
      }
      case "charge_qr": {
        const r = await this.resolve(await this.customers(), intent.customer_name);
        if (!r.ok) {
          await this.unknownCustomer(intent.customer_name, r.options);
          return;
        }
        await this.serialized(r.row.id, () => this.chargeWithQr(r.row.id));
        return;
      }
      case "add_credit":
      case "send_reminder":
      case "resend_reminder": {
        if (!intent.customer_name) {
          // "Vuélvele a mandar la notificación": el cliente de la última solicitud CoDi.
          const last = await this.lastPushedCustomer();
          if (!last) {
            await this.say("comercio", "¿A quién le reenvío el cobro? Por ejemplo: “Reenvíale el cobro a Doña Lupe”.");
            return;
          }
          await this.proposeReminder(last, provenance);
          return;
        }
        const r = await this.resolve(await this.customers(), intent.customer_name);
        if (!r.ok && r.options.length === 0 && intent.kind === "add_credit") {
          // Cliente nuevo: se ofrece darlo de alta y anotarle el fiado con un solo "Confirmar".
          const name = displayName(intent.customer_name);
          const p = await this.newProposal(
            { type: "CreateCustomer", name, credit_cents: intent.amount_cents, credit_concept: intent.concept ?? "Fiado" },
            provenance,
          );
          await this.say(
            "comercio",
            `No tengo a “${name}” en tus clientes. ¿Lo doy de alta y le anoto ${formatMXN(BigInt(intent.amount_cents))} de fiado?`,
            confirmButtons(p.id),
            p.id,
          );
          return;
        }
        if (!r.ok) {
          await this.unknownCustomer(intent.customer_name, r.options);
          return;
        }
        if (intent.kind === "add_credit") {
          const amount = formatMXN(BigInt(intent.amount_cents));
          // Con AUTO_COBRO_FIADO, al confirmar también sale el cobro a su celular, si hoy se le puede
          // mandar. Se decide aquí con la misma regla que usa el envío (planReminder con celular) y queda
          // en la propuesta (charge_after): se ejecuta exactamente lo que dice la pregunta, ni más ni menos.
          let alsoCharge = false;
          if (!intent.charge_now && this.d.chargeOnFiado === true) {
            const plan = await this.planReminder(r.row.id, { extraCents: BigInt(intent.amount_cents) });
            alsoCharge = plan.ok && plan.phone !== null;
          }
          const p = await this.newProposal(
            {
              type: "AddCredit",
              customer_id: r.row.id,
              amount_cents: intent.amount_cents,
              concept: intent.concept ?? (intent.charge_now ? "Cobro" : "Fiado"),
              ...(intent.charge_now ? { charge_now: true } : {}),
              ...(alsoCharge ? { charge_after: true } : {}),
            },
            provenance,
          );
          await this.say(
            "comercio",
            intent.charge_now
              ? `Le cobro a ${r.row.name} ${amount}${intent.concept ? ` por ${intent.concept}` : ""}: lo anoto y le mando la solicitud CoDi a su banco. ¿Confirmas?`
              : alsoCharge
                ? `Anoto ${amount} de fiado a ${r.row.name} y le mando el cobro a su celular. ¿Confirmas?`
                : `Anoto ${amount} de fiado a ${r.row.name}. ¿Confirmas?`,
            confirmButtons(p.id),
            p.id,
          );
        } else {
          await this.proposeReminder(r.row, provenance);
        }
        return;
      }
      case "payout":
        await this.proposePayout(intent, provenance);
        return;
    }
  }

  /**
   * Abono en efectivo («Doña Lupe me pagó $100 en efectivo»): se anota con un «Sí» del comercio, solo
   * hasta lo que debe. Si tiene una solicitud CoDi viva, no: podría pagarla también y pagaría doble.
   */
  private async proposeCashPayment(intent: Extract<Intent, { kind: "register_cash_payment" }>, provenance: Provenance): Promise<void> {
    const r = await this.resolve(await this.customers(), intent.customer_name);
    if (!r.ok) {
      await this.unknownCustomer(intent.customer_name, r.options);
      return;
    }
    const amount = BigInt(intent.amount_cents);
    const problem = await this.cashProblem(r.row.id, r.row.name, amount);
    if (problem) {
      await this.say("comercio", problem);
      return;
    }
    const balance = await ledgerBalance(this.d.db, this.d.merchantId, "1200", r.row.id);
    const p = await this.newProposal({ type: "RegisterCashPayment", customer_id: r.row.id, amount_cents: intent.amount_cents }, provenance);
    const rest = balance - amount;
    await this.say(
      "comercio",
      `Anoto ${formatMXN(amount)} en efectivo de ${r.row.name}. ` +
        (rest > 0n ? `Te quedaría debiendo ${formatMXN(rest)}.` : "Con eso queda sin deuda.") +
        " ¿Confirmas?",
      confirmButtons(p.id),
      p.id,
    );
  }

  /** Por qué no se puede anotar ese efectivo ahora (o null si sí se puede). */
  private async cashProblem(customerId: string, name: string, amount: bigint): Promise<string | null> {
    const balance = await ledgerBalance(this.d.db, this.d.merchantId, "1200", customerId);
    if (balance <= 0n) return `${name} no te debe nada, así que no anoto ese efectivo.`;
    if (amount > balance) {
      return `${name} te debe ${formatMXN(balance)}. Si te dio ${formatMXN(amount)}, anota ${formatMXN(balance)} y el resto es su cambio.`;
    }
    const live = await this.openCharge(customerId, undefined, { payableOnly: true });
    if (live) {
      const mins = live.expiresAt ? Math.max(1, Math.ceil((live.expiresAt.getTime() - this.d.now().getTime()) / 60_000)) : null;
      return (
        `${name} tiene un cobro por CoDi que todavía puede pagar` +
        (mins ? ` (vence en ${mins} min)` : "") +
        `. Para que no pague doble, anota el efectivo cuando venza.`
      );
    }
    return null;
  }

  private async answerBalance(name?: string): Promise<void> {
    const cs = await this.customers();
    if (name) {
      const r = await this.resolve(cs, name);
      if (!r.ok) {
        await this.say("comercio", `No tengo a “${name}” en tus clientes.`);
        return;
      }
      const b = await ledgerBalance(this.d.db, this.d.merchantId, "1200", r.row.id);
      const fav = await ledgerBalance(this.d.db, this.d.merchantId, "2100", r.row.id);
      await this.say("comercio", `${r.row.name} te debe ${formatMXN(b)}${fav > 0n ? ` y tiene ${formatMXN(fav)} a favor` : ""}.`);
      return;
    }
    const lines: string[] = [];
    for (const c of cs) {
      const b = await ledgerBalance(this.d.db, this.d.merchantId, "1200", c.id);
      if (b > 0n) lines.push(`• ${c.name}: ${formatMXN(b)}`);
    }
    await this.say("comercio", lines.length ? `Te deben:\n${lines.join("\n")}` : "Nadie te debe.");
  }

  private async proposePayout(intent: Extract<Intent, { kind: "payout" }>, provenance: Provenance): Promise<void> {
    const r = await this.resolve(await this.payees(), intent.payee_name);
    if (!r.ok) {
      await this.recordBlock("PayoutRequest", provenance, [`Beneficiario “${intent.payee_name}” no está en tu lista autorizada (R03).`]);
      await this.say("comercio", `🛡️ “${intent.payee_name}” no está en tu lista de proveedores autorizados. Por seguridad, solo le pago a proveedores de tu lista y no agrego nuevos desde el chat.`);
      return;
    }
    const p = await this.newProposal(
      { type: "PayoutRequest", payee_id: r.row.id, amount_cents: intent.amount_cents, concept: intent.concept ?? `Pago a ${r.row.alias}` },
      provenance,
    );
    const ctx = await loadOutflowContext(this.d.db, p.id, this.d.now(), this.d.verify, this.d.outflowHours ? { outflowHours: this.d.outflowHours } : {});
    const decision = evaluateOutflow(ctx.input);
    const amount = formatMXN(BigInt(intent.amount_cents));
    if (decision.decision === "allow") {
      await setProposalStatus(this.d.db, p.id, "queued", decision);
      await this.say("comercio", `✅ Dentro de tu permiso. Enviando ${amount} a ${r.row.alias} por SPEI…`, undefined, p.id);
      return;
    }
    const reasons = decision.rules_failed.map((f) => `${f.reason} (${f.rule_id})`);
    if (decision.decision === "deny") {
      await setProposalStatus(this.d.db, p.id, "rejected", decision);
      await this.recordBlock("PayoutRequest", provenance, reasons);
      await this.say("comercio", `🛡️ No envío ${amount} a ${r.row.alias}.\n• ${reasons.join("\n• ")}`, undefined, p.id);
      return;
    }
    await setProposalStatus(this.d.db, p.id, "awaiting_passkey", decision);
    await this.recordBlock("PayoutRequest", provenance, reasons);
    const actions: MessageAction[] = this.d.publicUrl
      ? [{ kind: "approve", label: "Aprobar el pago", url: `${this.d.publicUrl}/aprobar/${p.id}`, proposal_id: p.id }]
      : [];
    await this.say(
      "comercio",
      `🔐 Para enviar ${amount} a ${r.row.alias} necesito tu aprobación (un «sí» en el chat no basta):\n• ${reasons.join("\n• ")}`,
      actions,
      p.id,
    );
  }

  // ---------- botones ----------

  async confirm(proposalId: string): Promise<void> {
    const [p] = await this.d.db
      .select()
      .from(schema.proposals)
      .where(and(eq(schema.proposals.id, proposalId), eq(schema.proposals.merchantId, this.d.merchantId)));
    if (!p) return;
    if (p.status === "executing") {
      if (Date.now() - p.updatedAt.getTime() < STUCK_EXECUTION_MS) {
        await this.say("comercio", "Ese cobro se está procesando; en un momento te digo cómo quedó.");
        return;
      }
      // Quedó a medias (p. ej. se reinició el servidor): se cierra y se dice qué pudo pasar.
      const [closed] = await this.d.db
        .update(schema.proposals)
        .set({ status: "rejected", decision: { interrupted: true }, updatedAt: new Date() })
        .where(and(eq(schema.proposals.id, p.id), eq(schema.proposals.status, "executing")))
        .returning({ id: schema.proposals.id });
      if (closed) {
        await this.say(
          "comercio",
          "Ese cobro quedó a medias (se interrumpió mientras lo enviaba). Si era una solicitud al celular, puede que le haya llegado: revisa el panel y pídemelo de nuevo si hace falta.",
        );
      }
      return;
    }
    if (p.status !== "pending") {
      await this.say("comercio", alreadyAnswered(p.status));
      return;
    }
    const parsed = Proposal.parse(p.payload);
    if (parsed.type === "AddCredit") {
      await postEntries(this.d.db, [
        fiado({
          merchant_id: this.d.merchantId,
          idempotency_key: `proposal:${p.id}:fiado`,
          amount: parsed.amount_cents,
          customer_id: parsed.customer_id,
          memo: parsed.concept,
        }),
      ]);
      await setProposalStatus(this.d.db, p.id, "done");
      const [c] = await this.d.db.select().from(schema.customers).where(eq(schema.customers.id, parsed.customer_id));
      const bal = await ledgerBalance(this.d.db, this.d.merchantId, "1200", parsed.customer_id);
      await this.say("comercio", `Listo. ${c?.name} te debe ${formatMXN(bal)}.`);
      // Solo sale el cobro si se confirmó (charge_now o charge_after). Si no, con AUTO_COBRO_FIADO se
      // explica por qué no se le mandó, sin mandar nada que no se haya confirmado.
      if (parsed.charge_now || parsed.charge_after) await this.chargeAfterFiado(parsed.customer_id, parsed.provenance);
      else if (this.d.chargeOnFiado) await this.explainNoChargeAfterFiado(parsed.customer_id, c?.name ?? "tu cliente");
      return;
    }
    if (parsed.type === "CreateCustomer") {
      // Solo el mismo nombre cuenta como el mismo cliente (nunca uno parecido: el fiado iría a otra persona).
      const existing = (await this.customers()).find((c) => normalizeName(c.label) === normalizeName(parsed.name));
      const customerId = existing ? existing.id : id("c");
      if (!existing) {
        await this.d.db.insert(schema.customers).values({
          id: customerId,
          merchantId: this.d.merchantId,
          name: parsed.name,
          // Segunda barrera: en la tienda de ejemplo nunca se guarda un celular real.
          phone: parsed.phone && this.d.sample && realPhone10(parsed.phone) !== null ? `+52${samplePhone()}` : parsed.phone ?? null,
          // El cliente acepta mensajes por su cuenta (componente #14); hasta entonces no hay recordatorios.
          optIn: false,
          createdAt: this.d.now(),
        });
      }
      if (parsed.credit_cents) {
        await postEntries(this.d.db, [
          fiado({
            merchant_id: this.d.merchantId,
            idempotency_key: `proposal:${p.id}:fiado`,
            amount: parsed.credit_cents,
            customer_id: customerId,
            memo: parsed.credit_concept ?? "Fiado",
          }),
        ]);
      }
      await setProposalStatus(this.d.db, p.id, "done", { customer_id: customerId });
      const bal = await ledgerBalance(this.d.db, this.d.merchantId, "1200", customerId);
      await this.say(
        "comercio",
        existing
          ? `Ya tenías a ${existing.name} en tus clientes.` + (parsed.credit_cents ? ` Le anoté ${formatMXN(parsed.credit_cents)}: te debe ${formatMXN(bal)}.` : "")
          : `Listo, di de alta a ${parsed.name}.` +
              (parsed.credit_cents ? ` Te debe ${formatMXN(bal)}.` : "") +
              (parsed.phone ? "" : ` Sin celular, cóbrale con “QR para ${parsed.name}”.`),
      );
      return;
    }
    if (parsed.type === "SendReminder") {
      await this.sendReminder(p.id, parsed.customer_id);
      return;
    }
    if (parsed.type === "RegisterCashPayment") {
      const [c] = await this.d.db.select().from(schema.customers).where(eq(schema.customers.id, parsed.customer_id));
      const name = c?.name ?? "El cliente";
      // Entre la pregunta y el «Sí» pudo salir un cobro o llegar un pago: se revisa otra vez.
      const problem = await this.cashProblem(parsed.customer_id, name, parsed.amount_cents);
      if (problem) {
        await setProposalStatus(this.d.db, p.id, "rejected", { reason: "cash_check_failed" });
        await this.say("comercio", `No lo anoté. ${problem}`);
        return;
      }
      const out = await recordCashPayment(this.d.db, this.d.merchantId, {
        customer_id: parsed.customer_id,
        amount: parsed.amount_cents,
        idempotency_key: `proposal:${p.id}:efectivo`,
      });
      if (out.status === "over_balance") {
        await setProposalStatus(this.d.db, p.id, "rejected", { reason: "over_balance" });
        await this.say("comercio", `No lo anoté: ${name} ya solo te debe ${formatMXN(out.balance)}.`);
        return;
      }
      await setProposalStatus(this.d.db, p.id, "done");
      this.d.log({ msg: "cash_payment_recorded", merchant_id: this.d.merchantId, proposal_id: p.id, idempotency_key: `proposal:${p.id}:efectivo` });
      await this.say(
        "comercio",
        `Listo, anoté ${formatMXN(parsed.amount_cents)} en efectivo de ${name}. ` +
          (out.balance > 0n ? `Te debe ${formatMXN(out.balance)}.` : `Ya no te debe nada.`),
      );
    }
  }

  async cancel(proposalId: string): Promise<void> {
    // Solo se cancela lo que sigue pendiente (compare-and-set): si ya se está ejecutando, se dice.
    const [done] = await this.d.db
      .update(schema.proposals)
      .set({ status: "rejected", decision: { cancelled_by_user: true }, updatedAt: new Date() })
      .where(and(eq(schema.proposals.id, proposalId), eq(schema.proposals.merchantId, this.d.merchantId), eq(schema.proposals.status, "pending")))
      .returning({ id: schema.proposals.id });
    if (done) {
      await this.say("comercio", "Cancelado. No anoté nada.");
      return;
    }
    const [p] = await this.d.db
      .select({ status: schema.proposals.status })
      .from(schema.proposals)
      .where(and(eq(schema.proposals.id, proposalId), eq(schema.proposals.merchantId, this.d.merchantId)));
    if (p?.status === "executing") await this.say("comercio", "Ya no se puede cancelar: ese cobro se está enviando.");
    else if (p) await this.say("comercio", p.status === "rejected" ? "Eso ya estaba cancelado; no hice nada más." : `Ya no se puede cancelar: ${alreadyAnswered(p.status).charAt(0).toLowerCase()}${alreadyAnswered(p.status).slice(1)}`);
  }

  /**
   * Recordatorios programados (reglas del comercio, p. ej. viernes 10:00): un SendReminder por cada
   * cliente con saldo y opt-in. La política (72 h, horario, opt-in, un cobro abierto) se aplica igual
   * que en el chat; los que no pasan se omiten en silencio y al final va un solo resumen al comercio.
   */
  async runScheduledReminders(): Promise<{ sent: number; skipped: number; unknown?: number; failed?: number }> {
    const rows = await this.d.db
      .select({ id: schema.customers.id })
      .from(schema.customers)
      .where(and(eq(schema.customers.merchantId, this.d.merchantId), eq(schema.customers.optIn, true)));
    let sent = 0;
    let skipped = 0;
    let unknown = 0;
    let failed = 0;
    for (const r of rows) {
      if ((await ledgerBalance(this.d.db, this.d.merchantId, "1200", r.id)) <= 0n) continue;
      const p = await this.newProposal({ type: "SendReminder", customer_id: r.id }, "user_direct");
      const o = await this.sendReminder(p.id, r.id, { scheduled: true });
      if (o === "sent") sent++;
      else if (o === "unknown") unknown++;
      else if (o === "failed") failed++;
      else skipped++;
    }
    if (sent + skipped + unknown + failed > 0) {
      const parts = [`mandé ${sent} cobro${sent === 1 ? "" : "s"}`];
      if (skipped) {
        parts.push(`${skipped} no salieron (cobro abierto, recordatorio reciente o fuera de horario)`);
      }
      if (unknown) parts.push(`con ${unknown} pey no respondió y puede que sí les haya llegado (te avisé arriba)`);
      if (failed) parts.push(`${failed} fallaron por un error; inténtalo desde el chat`);
      await this.say("comercio", `Recordatorios programados: ${parts.join("; ")}.`);
    }
    return { sent, skipped, ...(unknown ? { unknown } : {}), ...(failed ? { failed } : {}) };
  }

  /**
   * Cobro automático al anotar un fiado: el cliente recibe el aviso por WhatsApp y la solicitud CoDi
   * en su banco. Es el mismo camino que "Cóbrale a…" → Confirmar, con todas sus reglas (permiso de
   * mensajes, horario, espera entre recordatorios, un solo cobro abierto); si alguna lo impide, se le
   * dice al comercio por qué y el fiado queda anotado igual.
   */
  /** AUTO_COBRO_FIADO sin cobro confirmado: dice por qué no se le mandó (nunca manda nada). */
  private async explainNoChargeAfterFiado(customerId: string, name: string): Promise<void> {
    const plan = await this.planReminder(customerId);
    if (!plan.ok) await this.say("comercio", `ℹ️ No le avisé a su banco todavía. ${plan.message}`);
    else if (plan.phone === null) {
      await this.say("comercio", `ℹ️ No le mandé el cobro: ${name} no tiene un celular válido para CoDi. Si está en la tienda, cóbrale con “QR para ${name}”.`);
    }
  }

  private async chargeAfterFiado(customerId: string, provenance: Provenance): Promise<void> {
    const plan = await this.planReminder(customerId);
    if (!plan.ok) {
      await this.say("comercio", `ℹ️ No le avisé a su banco todavía. ${plan.message}`);
      return;
    }
    // Lo que el comercio confirmó (el fiado) ya implica avisar; se guarda el plan como en proposeReminder.
    const p = await this.newProposal({ type: "SendReminder", customer_id: customerId }, provenance);
    const planned: PlannedReminder = { mode: plan.mode, amount: plan.amount.toString(), at: this.d.now().toISOString() };
    await setProposalStatus(this.d.db, p.id, "pending", { planned, checks: plan.checks });
    await this.sendReminder(p.id, customerId);
  }

  /**
   * Decide si hoy se le puede cobrar al cliente por su celular, y cómo (código, no LLM). Se evalúa
   * al proponer (para no pedir "Confirmar" en vano) y otra vez al ejecutar.
   * - "new": recordatorio normal (mensaje + solicitud CoDi), si pasa la política de recordatorios.
   * - "resend": solo la solicitud CoDi, si lo único que lo impide es P03 y la anterior venció sin
   *   pago (evaluateResend). Nunca hay dos solicitudes vivas: así no puede pagar doble.
   */
  private async planReminder(customerId: string, opts: { scheduled?: boolean; extraCents?: bigint } = {}, at?: Date): Promise<ReminderPlan> {
    // Una sola hora por ejecución: lo que estaba vivo al consultar a pey sigue vivo al decidir.
    const now = at ?? this.d.now();
    const [c] = await this.d.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    if (!c) return { ok: false, name: "", message: "No encontré a ese cliente.", decision: { reason: "customer_not_found" } };
    // extraCents: para preguntar antes de anotar un fiado, con el saldo que tendrá después.
    const balance = (await ledgerBalance(this.d.db, this.d.merchantId, "1200", customerId)) + (opts.extraCents ?? 0n);
    if (balance <= 0n) {
      return {
        ok: false,
        name: c.name,
        message: `${c.name} no te debe nada, así que no hay cobro que mandar. Si se llevó algo, dime “${c.name} se llevó $…”.`,
        decision: {
          rules_failed: [{ rule_id: "P01", reason: "El cliente no tiene saldo pendiente." }],
          // Sin saldo no se revisa lo demás.
          checks: reminderChecks(
            { allow: false, rules_failed: [{ rule_id: "P01", reason: "El cliente no tiene saldo pendiente." }] },
            { skipped: ["P02", "P03", "P04", "P05", "P06"] },
          ),
        },
      };
    }
    // Marca como vencidos los cobros que ya vencieron; uno vivo impide otra solicitud (pagaría doble).
    const open = await this.openCharge(customerId, now);
    // Recordatorios previos = cobros que sí le llegaron al cliente por este canal: no cuentan los QR
    // de mostrador, los cancelados (la solicitud no salió) ni los simulados cuando el cobro es real.
    const delivered = and(
      eq(schema.charges.customerId, customerId),
      ne(schema.charges.status, "cancelled"),
      or(isNull(schema.charges.channel), ne(schema.charges.channel, "codi_qr")),
      or(isNull(schema.charges.provider), eq(schema.charges.provider, this.d.gateway.name)),
    );
    const [lastReminder] = await this.d.db
      .select()
      .from(schema.charges)
      .where(and(delivered, isNull(schema.charges.resendOf)))
      .orderBy(desc(schema.charges.createdAt))
      .limit(1);
    const intervalMs = this.d.reminderMinIntervalMs ?? REMINDER_MIN_INTERVAL_HOURS * HOUR_MS;
    const policy = evaluateReminder({
      now,
      ledger_balance: balance,
      amount: balance,
      last_reminder_at: lastReminder?.createdAt ?? null,
      min_interval_ms: intervalMs,
      ...(this.d.reminderHours ? { hours: this.d.reminderHours } : {}),
      // P05: el permiso es para recibir mensajes. En una tienda sin cuenta conectada (cobro simulado) no
      // sale ningún mensaje ni solicitud real (el canal tampoco le escribe a quien no aceptó): no aplica.
      opt_in: c.optIn || this.d.gateway.simulated,
      template_id: REMINDER_TEMPLATE,
      approved_template_ids: [REMINDER_TEMPLATE],
    });
    // En una tienda simulada (p. ej. la tienda de ejemplo, con celulares ficticios que empiezan con 0) la
    // solicitud también es simulada: no sale nada real, así que basta con que el cliente tenga un celular
    // anotado. En vivo solo cuenta un celular real.
    const phone = (await customerPhone10(this.d.db, customerId)) ?? (this.d.gateway.simulated && c.phone ? "0000000000" : null);
    // Lo que Cuadra revisó (para mostrar al confirmar). P05 no aplica en una tienda simulada: se marca
    // como no revisada en vez de "bien" (decisión 15-nov-2026).
    const skipped = this.d.gateway.simulated ? ["P05"] : [];
    const checks = reminderChecks(policy, { skipped });
    if (policy.allow && !open) return { ok: true, name: c.name, mode: "new", amount: balance, phone, resendOf: null, resendNumber: 0, checks };

    const resendsOf = async (reminderId: string): Promise<number> => {
      const [{ n } = { n: 0 }] = await this.d.db
        .select({ n: count() })
        .from(schema.charges)
        .where(and(eq(schema.charges.resendOf, reminderId), ne(schema.charges.status, "cancelled")));
      return n;
    };
    const onlyP03 = policy.rules_failed.length === 1 && policy.rules_failed[0]!.rule_id === "P03";
    const nextReminder = lastReminder ? ceilToMinute(new Date(lastReminder.createdAt.getTime() + intervalMs)) : null;
    const describe = (failed: PolicyFailure[]) =>
      failed.map((f) => (f.rule_id === "P03" && nextReminder ? `${f.reason} El siguiente se puede ${formatMxWhen(nextReminder, now)}.` : f.reason));

    if (open) {
      // Con un cobro vivo no sale otro (ni QR): primero se paga o vence. Se dice qué sigue después.
      const openMsg = this.openChargeMessage(c.name, open, now);
      // El cobro vivo no es una regla P: se agrega como fila para que nadie lea «todo bien» en algo que no se hizo.
      const decision = { ...policy, open_charge: open.id, checks: [...checks, { rule_id: "COBRO_ABIERTO", label: "Sin otro cobro abierto", status: "fail" as const }] };
      if (open.channel === "codi_pn" && phone && !opts.scheduled) {
        if (policy.allow) return { ok: false, name: c.name, message: `${openMsg} Si no la paga, cuando venza puedes volver a cobrarle.`, decision };
        if (onlyP03 && lastReminder) {
          const n = await resendsOf(lastReminder.id);
          if (n < REMINDER_MAX_RESENDS) {
            return {
              ok: false,
              name: c.name,
              message: `${openMsg} Si no la paga, cuando venza pídeme “vuélvele a mandar la notificación” y se la reenvío (reenvío ${n + 1} de ${REMINDER_MAX_RESENDS}).`,
              decision,
            };
          }
        }
      }
      const reasons = describe(policy.rules_failed);
      return { ok: false, name: c.name, message: reasons.length ? `${openMsg}\nAdemás:\n• ${reasons.join("\n• ")}` : openMsg, decision };
    }

    let failed = policy.rules_failed;
    let resend: ReminderDecision | null = null;
    let shownResend: ReminderDecision | null = null;
    if (!opts.scheduled && lastReminder && failed.some((f) => f.rule_id === "P03")) {
      const [lastCharge] = await this.d.db.select().from(schema.charges).where(delivered).orderBy(desc(schema.charges.createdAt)).limit(1);
      const n = await resendsOf(lastReminder.id);
      resend = evaluateResend(policy, {
        last_charge: lastCharge ? { status: lastCharge.status, channel: lastCharge.channel } : null,
        resends_in_cycle: n,
      });
      if (resend.allow && phone) {
        return { ok: true, name: c.name, mode: "resend", amount: balance, phone, resendOf: lastReminder.id, resendNumber: n + 1, checks: reminderChecks(policy, { resend, skipped }) };
      }
      // Se explica por qué no se puede reenviar, sin repetir las reglas que ya fallaron.
      const extra = resend.rules_failed.filter((f) => f.rule_id === "P07" || f.rule_id === "P08");
      if (resend.allow && !phone) extra.push({ rule_id: "P07", reason: "No tiene un celular válido para CoDi." });
      failed = [...failed, ...extra];
      // Lo que se muestra como revisado incluye esa falta de celular (P07).
      if (resend.allow && !phone) shownResend = { allow: false, rules_failed: [...resend.rules_failed, ...extra] };
      else shownResend = resend;
    }
    return {
      ok: false,
      name: c.name,
      message: `No mando el cobro a ${c.name}:\n• ${describe(failed).join("\n• ")}\nSi está en la tienda, cóbrale con “QR para ${c.name}”.`,
      decision: { ...policy, ...(resend ? { resend } : {}), checks: shownResend ? reminderChecks(policy, { resend: shownResend, skipped }) : checks },
    };
  }

  /** "Doña Lupe ya tiene una solicitud abierta… vence a las 16:11". */
  private openChargeMessage(name: string, open: typeof schema.charges.$inferSelect, now: Date): string {
    const what = open.channel === "codi_pn" ? "una solicitud CoDi abierta" : open.channel === "codi_qr" ? "un QR abierto" : "un cobro abierto";
    const amount = open.amountCents !== null ? ` de ${formatMXN(open.amountCents)}` : "";
    const until = open.expiresAt ? ` que vence ${formatMxWhen(ceilToMinute(new Date(open.expiresAt.getTime() + CHARGE_EXPIRY_GRACE_MS)), now)}` : "";
    return `${name} ya tiene ${what}${amount} (ref. ${open.reference})${until}. Espera a que la pague o a que venza para no cobrarle doble.`;
  }

  /** Propone el cobro al celular: si la política no lo permite, lo dice de una vez, sin pedir "Confirmar". */
  private async proposeReminder(customer: { id: string; name: string }, provenance: Provenance): Promise<void> {
    const plan = await this.planReminder(customer.id);
    const p = await this.newProposal({ type: "SendReminder", customer_id: customer.id }, provenance);
    if (!plan.ok) {
      await setProposalStatus(this.d.db, p.id, "rejected", plan.decision);
      await this.say("comercio", plan.message);
      return;
    }
    // Lo que se le muestra al comercio es lo que se ejecuta: si al confirmar cambió, se vuelve a pedir.
    const planned: PlannedReminder = { mode: plan.mode, amount: plan.amount.toString(), at: this.d.now().toISOString() };
    await setProposalStatus(this.d.db, p.id, "pending", { planned, checks: plan.checks });
    const amount = formatMXN(plan.amount);
    await this.say(
      "comercio",
      plan.mode === "resend"
        ? `La solicitud anterior a ${customer.name} venció sin pago. Le reenvío la solicitud CoDi de ${amount} a su celular, sin otro mensaje (reenvío ${plan.resendNumber} de ${REMINDER_MAX_RESENDS}). ¿Confirmas?`
        : plan.phone
          ? `Le mando a ${customer.name} su cobro de ${amount} por CoDi. ¿Confirmas?`
          : `${customer.name} no tiene un celular válido para CoDi. Le dejo el recordatorio de ${amount} con una referencia para que te pague por transferencia. ¿Confirmas?`,
      confirmButtons(p.id),
      p.id,
    );
  }

  /** Cliente de la última solicitud CoDi al celular ("vuélvele a mandar la notificación"). */
  private async lastPushedCustomer(): Promise<{ id: string; name: string } | null> {
    const [row] = await this.d.db
      .select({ id: schema.customers.id, name: schema.customers.name })
      .from(schema.charges)
      .innerJoin(schema.customers, eq(schema.customers.id, schema.charges.customerId))
      .where(
        and(
          eq(schema.charges.merchantId, this.d.merchantId),
          eq(schema.charges.channel, "codi_pn"),
          ne(schema.charges.status, "cancelled"),
          eq(schema.charges.provider, this.d.gateway.name),
        ),
      )
      .orderBy(desc(schema.charges.createdAt))
      .limit(1);
    return row ?? null;
  }

  /**
   * Los cobros a un mismo cliente (solicitudes CoDi y QR) se ejecutan de uno en uno (un solo proceso
   * de API): dos confirmaciones simultáneas no pueden dejar dos solicitudes vivas. Clientes distintos
   * no se esperan entre sí.
   */
  private serialized<T>(customerId: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.chargeLocks.get(customerId) ?? Promise.resolve();
    const run = prev.then(fn, fn);
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.chargeLocks.set(customerId, tail);
    void tail.then(() => {
      if (this.chargeLocks.get(customerId) === tail) this.chargeLocks.delete(customerId);
    });
    return run;
  }

  /**
   * Antes de otra solicitud o un QR: pregunta a pey por las solicitudes al celular recientes que
   * Cuadra dio por vencidas con su reloj. Si alguna ya se pagó (webhook perdido o tardío), se
   * registra ahí mismo. Si pey no responde, no se manda nada: podría estar pagada (fail closed).
   */
  private async settleRecentWithProvider(customerId: string, at: Date): Promise<{ ok: true } | { ok: false; error: string }> {
    if (this.d.gateway.simulated) return { ok: true };
    await this.openCharge(customerId, at); // marca como vencidas las que ya pasaron su vigencia
    const since = new Date(at.getTime() - RECENT_PROVIDER_CHECK_MS);
    const rows = await this.d.db
      .select()
      .from(schema.charges)
      .where(
        and(
          eq(schema.charges.customerId, customerId),
          eq(schema.charges.status, "expired"),
          eq(schema.charges.channel, "codi_pn"),
          eq(schema.charges.provider, this.d.gateway.name),
          isNotNull(schema.charges.providerChargeId),
          gte(schema.charges.createdAt, since),
        ),
      );
    for (const r of rows) {
      let tx: PeyTransaction;
      try {
        tx = await this.d.gateway.getTransaction(r.providerChargeId!);
      } catch (e) {
        return { ok: false, error: e instanceof Error ? e.message : String(e) };
      }
      if (tx.status === "PAID") await this.applyPayment(tx);
    }
    return { ok: true };
  }

  /**
   * "sent": salió. "skipped": la política o el estado no lo permitieron (con scheduled no se avisa uno
   * por uno). "unknown": pudo haber salido (pey no respondió). "failed": no salió por un error.
   */
  private sendReminder(proposalId: string, customerId: string, opts: { scheduled?: boolean } = {}): Promise<ReminderOutcome> {
    return this.serialized(customerId, () => this.sendReminderNow(proposalId, customerId, opts));
  }

  private async sendReminderNow(proposalId: string, customerId: string, opts: { scheduled?: boolean }): Promise<ReminderOutcome> {
    // Una propuesta se ejecuta una sola vez aunque llegue "Confirmar" dos veces.
    const [claimed] = await this.d.db
      .update(schema.proposals)
      .set({ status: "executing", updatedAt: new Date() })
      .where(and(eq(schema.proposals.id, proposalId), eq(schema.proposals.status, "pending")))
      .returning({ id: schema.proposals.id, decision: schema.proposals.decision });
    if (!claimed) return "skipped";

    // Estado del cobro para limpiar si algo falla a medio camino.
    const st: ExecState = { chargeId: null, pushAttempted: false, expiresAt: null, name: "" };
    try {
      return await this.executeReminder(proposalId, customerId, opts, claimed.decision as { planned?: PlannedReminder } | null, st);
    } catch (e) {
      const error = e instanceof Error ? e.message : String(e);
      this.d.log({ msg: "reminder_failed", merchant_id: this.d.merchantId, proposal_id: proposalId, error, push_attempted: st.pushAttempted });
      if (st.chargeId && !st.pushAttempted) {
        // La solicitud nunca se pidió: el cobro no existe para el cliente y se cancela.
        await this.d.db.update(schema.charges).set({ status: "cancelled" }).where(eq(schema.charges.id, st.chargeId)).catch(() => undefined);
        await setProposalStatus(this.d.db, proposalId, "rejected", { error }).catch(() => undefined);
        if (!opts.scheduled) await this.say("comercio", `⚠️ No pude completar el cobro: ${error}. Intenta de nuevo.`).catch(() => undefined);
        return "failed";
      }
      if (st.chargeId) {
        // Ya se le pidió a pey: pudo haber salido. El cobro ya está marcado como solicitud y bloquea
        // otra hasta que venza; se dice la verdad, aun en los recordatorios programados.
        await setProposalStatus(this.d.db, proposalId, "done", { charge_id: st.chargeId, push: "unknown", error }).catch(() => undefined);
        const until = st.expiresAt ? ` hasta que venza (${formatMxWhen(ceilToMinute(new Date(st.expiresAt.getTime() + CHARGE_EXPIRY_GRACE_MS)), this.d.now())})` : "";
        await this.say(
          "comercio",
          `⚠️ Algo falló después de pedirle la solicitud a pey (${error}). Puede que le haya llegado a ${st.name}: para no cobrarle doble, no mando otra${until}.`,
        ).catch(() => undefined);
        return "unknown";
      }
      await setProposalStatus(this.d.db, proposalId, "rejected", { error }).catch(() => undefined);
      if (!opts.scheduled) await this.say("comercio", `⚠️ No pude completar el cobro: ${error}. Intenta de nuevo.`).catch(() => undefined);
      return "failed";
    }
  }

  private async executeReminder(
    proposalId: string,
    customerId: string,
    opts: { scheduled?: boolean },
    decision: { planned?: PlannedReminder } | null,
    st: ExecState,
  ): Promise<ReminderOutcome> {
    const reject = async (message: string, why: Record<string, unknown>): Promise<ReminderOutcome> => {
      await setProposalStatus(this.d.db, proposalId, "rejected", why);
      if (!opts.scheduled) await this.say("comercio", message);
      return "skipped";
    };
    const at = this.d.now();
    const planned = decision?.planned ?? null;
    // Lo que el comercio confirma desde el chat siempre trae lo que se le propuso; sin eso (p. ej. un
    // botón de antes de esta versión) no se sabe qué aprobó, así que se vuelve a pedir.
    if (!opts.scheduled && !planned) {
      return reject("Esa propuesta ya no aplica. Pídemelo de nuevo y te digo cómo queda.", { stale_proposal: true });
    }
    if (planned && at.getTime() - Date.parse(planned.at) > PROPOSAL_TTL_MS) {
      return reject("Esa propuesta ya venció (dura 10 min). Pídemelo de nuevo y te digo cómo queda.", { expired_proposal: true, planned });
    }
    // Un pago que pey ya tenía y Cuadra no (webhook perdido) se registra antes de decidir.
    const settled = await this.settleRecentWithProvider(customerId, at);
    if (!settled.ok) {
      const [c] = await this.d.db.select({ name: schema.customers.name }).from(schema.customers).where(eq(schema.customers.id, customerId));
      return reject(
        `⚠️ No pude confirmar con pey si ${c?.name ?? "el cliente"} ya pagó la solicitud anterior (${settled.error}). Para no cobrarle doble, no mando otra: intenta en unos minutos.`,
        { provider_check_failed: settled.error },
      );
    }
    const plan = await this.planReminder(customerId, opts, at);
    if (!plan.ok) return reject(plan.message, plan.decision);
    if (planned && (planned.mode !== plan.mode || planned.amount !== plan.amount.toString())) {
      const now = plan.mode === "resend" ? `reenviarle la solicitud de ${formatMXN(plan.amount)}` : `mandarle un cobro de ${formatMXN(plan.amount)}`;
      return reject(`Algo cambió desde que te lo propuse: ahora tocaría ${now} a ${plan.name}. Pídemelo de nuevo para confirmarlo.`, {
        plan_changed: true,
        planned,
        now: { mode: plan.mode, amount: plan.amount.toString() },
      });
    }

    const now = this.d.now();
    const { phone, amount: balance, name } = plan;
    st.name = name;
    const chargeId = id("ch");
    const reference = await newChargeReference(this.d.db, this.d.merchantId);
    const expiresAt = new Date(now.getTime() + PN_TTL_S * 1000);
    // Con celular, el cobro nace marcado como solicitud CoDi (proveedor, canal, 6 min): si algo falla
    // después de llamar a pey, igual bloquea otra solicitud o un QR hasta que venza.
    const { publicToken } = await insertCharge(this.d.db, {
      id: chargeId,
      merchantId: this.d.merchantId,
      customerId,
      reference,
      amountCents: balance,
      now,
      resendOf: plan.resendOf,
      ...(phone ? { via: { provider: this.d.gateway.name, channel: "codi_pn" as const, expiresAt } } : {}),
    });
    st.chargeId = chargeId;
    if (phone) st.expiresAt = expiresAt;
    const [merchant] = await this.d.db.select().from(schema.merchants).where(eq(schema.merchants.id, this.d.merchantId));
    const concept = `Fiado ${merchant?.name ?? ""}`.slice(0, 40);
    const amount = formatMXN(balance);

    // Resultado de la solicitud: "sent" (pey la aceptó), "rejected" (pey la rechazó, 4xx: no existe),
    // "unknown" (red, 5xx o tiempo agotado: pudo haberse creado y el cliente pagarla).
    let outcome: "none" | "sent" | "rejected" | "unknown" = "none";
    let codiId: string | null = null;
    let failure: string | null = null;
    if (phone) {
      st.pushAttempted = true;
      let providerChargeId: string | null = null;
      try {
        const pn = await this.d.gateway.requestPayment({
          amount_cents: balance,
          phone10: phone,
          concept,
          num_ref: reference,
          metadata: { cuadra_charge_id: chargeId },
          ttl_s: PN_TTL_S,
          ...(merchant?.peyBankAccountId ? { bank_account_id: merchant.peyBankAccountId } : {}),
        });
        outcome = "sent";
        providerChargeId = pn.provider_charge_id;
        codiId = pn.codi_id ?? null;
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
        outcome = e instanceof PeyApiError && e.status < 500 ? "rejected" : "unknown";
        // Principio 12: se reporta lo que respondió pey (sin secretos) para poder escalarlo.
        this.d.log({
          msg: "pey_pn_failed",
          merchant_id: this.d.merchantId,
          proposal_id: proposalId,
          charge_id: chargeId,
          outcome,
          error: failure,
          ...(e instanceof PeyApiError ? { status: e.status, type: e.type, request_id: e.requestId } : {}),
        });
      }
      if (outcome === "sent") {
        this.d.log({
          msg: "pey_pn_sent",
          merchant_id: this.d.merchantId,
          proposal_id: proposalId,
          charge_id: chargeId,
          transaction_id: providerChargeId,
          codi_id: codiId,
          ...(plan.resendOf ? { resend_of: plan.resendOf, resend_number: plan.resendNumber } : {}),
        });
      }
      if (outcome === "sent" && providerChargeId) {
        // El cobro ya está marcado como solicitud; aquí solo se guarda el id de pey (con un reintento).
        // Si aun así falla, el cobro sigue abierto hasta que venza y el pago se reconoce por la metadata.
        const id = providerChargeId;
        const attach = async (): Promise<void> => {
          await attachProviderCharge(this.d.db, chargeId, { provider: this.d.gateway.name, providerChargeId: id, channel: "codi_pn", expiresAt });
        };
        await attach().catch(async (e: unknown) => {
          this.d.log({ msg: "attach_charge_failed", charge_id: chargeId, error: e instanceof Error ? e.message : String(e) });
          await attach();
        });
      }
    }

    if (outcome === "rejected") {
      // pey rechazó la solicitud (p. ej. el celular no está registrado en CoDi): no existe, así que
      // el cobro se cancela, no cuenta como recordatorio y al cliente no se le manda nada.
      await this.d.db.update(schema.charges).set({ status: "cancelled" }).where(eq(schema.charges.id, chargeId));
      await reject(
        `⚠️ No salió la solicitud CoDi de ${amount} a ${name}${failure ? `: ${failure}` : ""}. No le mandé nada. ` +
          `Revisa que su celular esté registrado en CoDi en la app de su banco, o cóbrale con “QR para ${name}”.`,
        { charge_id: chargeId, push_failed: failure },
      );
      return "failed";
    }
    if (outcome === "unknown") {
      await setProposalStatus(this.d.db, proposalId, "done", { charge_id: chargeId, push: "unknown", error: failure });
      // Se avisa aunque sea un recordatorio programado: puede haber una solicitud viva en su celular.
      const lastResend = plan.mode === "resend" && plan.resendNumber >= REMINDER_MAX_RESENDS;
      await this.say(
        "comercio",
        `⚠️ pey no respondió bien${failure ? ` (${failure})` : ""}. Puede que la solicitud de ${amount} sí le haya llegado a ${name}: ` +
          `para no cobrarle doble, no mando otra hasta que venza (${formatMxWhen(ceilToMinute(new Date(expiresAt.getTime() + CHARGE_EXPIRY_GRACE_MS)), now)}). ` +
          (lastResend
            ? `Ya fue el último reenvío: después cóbrale con “QR para ${name}”.`
            : `Después pídeme “vuélvele a mandar la notificación” o cóbrale con “QR para ${name}”.`),
      );
      return "unknown";
    }

    const pushed = outcome === "sent";
    await setProposalStatus(this.d.db, proposalId, "done", {
      charge_id: chargeId,
      pushed,
      ...(codiId ? { codi_id: codiId } : {}),
      ...(plan.resendOf ? { resend_of: plan.resendOf, resend_number: plan.resendNumber } : {}),
    });
    const sim = this.d.gateway.simulated;
    const simPay: MessageAction[] = pushed && sim ? [{ kind: "pay", label: `Simular que ${name} paga`, url: `/api/sim/pay/${chargeId}` }] : [];
    const validity = `vigente ${PN_TTL_S / 60} min`;

    if (plan.mode === "resend") {
      // Reenvío: solo la solicitud CoDi; al cliente no le llega otro mensaje.
      await this.say(
        "comercio",
        sim
          ? `🔁 Preparé otra vez el cobro de ${amount} para ${name} (dinero simulado, reenvío ${plan.resendNumber} de ${REMINDER_MAX_RESENDS}). Toca «Simular que ${name} paga» y verás cómo se anota solo.`
          : `🔁 Le reenvié a ${name} la solicitud CoDi de ${amount} (${validity}, reenvío ${plan.resendNumber} de ${REMINDER_MAX_RESENDS}). ` +
            `Le llega como notificación de la app de su banco. Te aviso cuando pague.`,
        simPay,
      );
      return "sent";
    }
    await this.say(
      customerId,
      `Hola ${name} 👋 Te saludamos de ${merchant?.name}. Tu cuenta va en ${amount}.\n` +
        (pushed
          ? `Te mandamos la solicitud de cobro a tu celular: la abres en la app de tu banco y la apruebas, sin capturar CLABE ni pagar comisión. Ref. ${reference}.\n`
          : `Ref. ${reference}.\n`) +
        // Enlace de solo lectura para ver el cobro (la plantilla de Meta no lleva enlaces: solo va en
        // el mensaje normal, dentro de la ventana de 24 h, y en el chat de prueba).
        (this.d.publicUrl ? `Ve tu cobro aquí: ${this.d.publicUrl}/cobro/${publicToken}\n` : "") +
        "Si hoy no se puede, no pasa nada: dinos cuándo te queda bien. ¡Gracias por tu confianza!",
      simPay,
      undefined,
      { name: "cuadra_cobro_fiado", params: [name, merchant?.name ?? "tu tienda", amount, reference] },
    );
    await this.say(
      "comercio",
      pushed
        ? sim
          ? `📨 Preparé el cobro de ${amount} para ${name} (dinero simulado). Toca «Simular que ${name} paga» y verás cómo se anota solo.`
          : `📨 pey aceptó la solicitud CoDi de ${amount} para ${name} (${validity}). ` +
            `Le llega como notificación de la app de su banco si su celular está registrado en CoDi. Te aviso cuando pague.`
        : `⚠️ ${name} no tiene un celular válido para CoDi. Le dejé el recordatorio con la referencia ${reference}; si está en la tienda, cóbrale con “QR para ${name}”.`,
      // Tienda simulada: el comercio puede hacer la parte del cliente y ver la página que le llegó.
      pushed && sim ? [...simPay, { kind: "link", label: "Ver lo que le llegó", url: `/cobro/${publicToken}` }] : undefined,
    );
    return "sent";
  }

  /** Cobro vigente del cliente; los vencidos en el proveedor ya no bloquean uno nuevo. */
  private async openCharge(customerId: string, at?: Date, opts: { payableOnly?: boolean } = {}) {
    return openChargeFor(this.d.db, customerId, at ?? this.d.now(), opts);
  }

  /** Cobro en mostrador: QR CoDi por el saldo exacto, que el cliente escanea con su banco. */
  private async chargeWithQr(customerId: string): Promise<void> {
    const now = this.d.now();
    const [c] = await this.d.db.select().from(schema.customers).where(eq(schema.customers.id, customerId));
    if (!c) return;
    const settled = await this.settleRecentWithProvider(customerId, now);
    if (!settled.ok) {
      await this.say(
        "comercio",
        `⚠️ No pude confirmar con pey si ${c.name} ya pagó la solicitud anterior (${settled.error}). Para no cobrarle doble, no genero el QR: intenta en unos minutos.`,
      );
      return;
    }
    const balance = await ledgerBalance(this.d.db, this.d.merchantId, "1200", customerId);
    if (balance <= 0n) {
      await this.say("comercio", `${c.name} no te debe nada.`);
      return;
    }
    // Un recordatorio solo con referencia no es una solicitud que se apruebe en el banco: no impide el
    // QR y se conserva (sigue contando para la política y para identificar una transferencia).
    const open = await this.openCharge(customerId, now, { payableOnly: true });
    if (open) {
      await this.say("comercio", this.openChargeMessage(c.name, open, now));
      return;
    }
    const [merchant] = await this.d.db.select().from(schema.merchants).where(eq(schema.merchants.id, this.d.merchantId));
    const chargeId = id("ch");
    const reference = await newChargeReference(this.d.db, this.d.merchantId);
    const { publicToken } = await insertCharge(this.d.db, {
      id: chargeId,
      merchantId: this.d.merchantId,
      customerId,
      reference,
      amountCents: balance,
      now,
      via: { provider: this.d.gateway.name, channel: "codi_qr", expiresAt: new Date(now.getTime() + QR_TTL_S * 1000) },
    });
    try {
      const qr = await this.d.gateway.createQr({
        amount_cents: balance,
        concept: `Fiado ${merchant?.name ?? ""}`.slice(0, 40),
        num_ref: reference,
        metadata: { cuadra_charge_id: chargeId },
        ...(merchant?.peyBankAccountId ? { bank_account_id: merchant.peyBankAccountId } : {}),
      });
      await attachProviderCharge(this.d.db, chargeId, {
        provider: this.d.gateway.name,
        providerChargeId: qr.provider_charge_id,
        channel: "codi_qr",
        expiresAt: new Date(now.getTime() + QR_TTL_S * 1000),
      });
      const amount = formatMXN(balance);
      // Tienda simulada: no hay QR de pey, así que se dibuja uno de verdad que abre la página de cobro
      // del cliente (/cobro/<token>): quien lo escanee ve su cobro, sin dinero real de por medio.
      const image = qr.image_png_base64
        ? `data:image/png;base64,${qr.image_png_base64}`
        : this.d.gateway.simulated
          ? await QRCode.toDataURL(`${this.d.publicUrl ?? ""}/cobro/${publicToken}`, { margin: 1, width: 480, errorCorrectionLevel: "M" })
          : null;
      const actions: MessageAction[] = [
        {
          kind: "qr",
          label: "QR CoDi",
          ...(image ? { url: image } : {}),
          // Para la pantalla de cobro del portal: monto en centavos, a quién y hasta cuándo vale.
          who: c.name,
          amount: balance.toString(),
          reference,
          expires_at: new Date(now.getTime() + QR_TTL_S * 1000).toISOString(),
        },
      ];
      if (this.d.gateway.simulated) actions.push({ kind: "pay", label: `Simular que ${c.name} paga`, url: `/api/sim/pay/${chargeId}` });
      await this.say("comercio", `📱 Que ${c.name} escanee este QR con la app de su banco: ${amount}, ref. ${reference}. Vale ${QR_TTL_S / 60} min.`, actions);
    } catch (e) {
      // Un QR que no se le mostró a nadie no se puede pagar: se cancela.
      await this.d.db.update(schema.charges).set({ status: "cancelled" }).where(eq(schema.charges.id, chargeId));
      await this.say("comercio", `⚠️ No pude generar el QR: ${e instanceof Error ? e.message : String(e)}`);
    }
  }

  // ---------- pagos recibidos ----------

  /** Webhook de pey: verifica firma, deduplica por webhook-id y confirma cada pago contra la API. */
  async handlePeyWebhook(rawBody: string, headers: Record<string, string | undefined>): Promise<{ status: number; body: unknown }> {
    if (!this.d.peyWebhookSecret) return { status: 503, body: { error: "pey no configurado" } };
    let evt;
    try {
      evt = parsePeyWebhook(rawBody, headers, this.d.peyWebhookSecret);
    } catch (e) {
      if (e instanceof WebhookSignatureError) return { status: 400, body: { error: "firma inválida" } };
      throw e;
    }
    const fresh = await this.d.db
      .insert(schema.webhookEvents)
      .values({ provider: "pey", eventId: evt.event_id, payload: JSON.parse(rawBody) })
      .onConflictDoNothing()
      .returning({ id: schema.webhookEvents.eventId });
    if (fresh.length === 0) return { status: 200, body: { duplicate: true } };
    if (evt.kind === "ignored") return { status: 200, body: { ignored: evt.original_type } };
    try {
      for (const txId of evt.transaction_ids) {
        // "Confirma el pago desde el servidor": no confiamos en el monto del webhook.
        const tx = await this.d.gateway.getTransaction(txId);
        if (tx.status !== "PAID") continue;
        await this.applyPayment(tx);
      }
    } catch (e) {
      // Se borra el registro del evento para que el reintento de pey lo vuelva a procesar.
      await this.d.db
        .delete(schema.webhookEvents)
        .where(and(eq(schema.webhookEvents.provider, "pey"), eq(schema.webhookEvents.eventId, evt.event_id)));
      throw e;
    }
    return { status: 200, body: { ok: true } };
  }

  /** Modo simulado: el cliente aprobó el cobro en su "banco". Pasa por el mismo camino que pey. */
  async simulatePaid(providerChargeId: string): Promise<void> {
    if (!this.d.gateway.simulated) throw new Error("Solo en modo simulado");
    await this.applyPayment(await this.d.gateway.getTransaction(providerChargeId));
  }

  async applyPayment(tx: PeyTransaction): Promise<void> {
    // Aportaciones de tanda: van directo a la cuenta del integrante en turno, no al comercio.
    if (await this.tanda.applyPayment(tx)) return;
    const out = await recordProviderPayment(this.d.db, this.d.merchantId, {
      provider: this.d.gateway.name,
      transaction_id: tx.id,
      payable_id: tx.payable_id,
      base_cents: tx.base_cents,
      gross_cents: tx.amount_cents,
      tip_cents: tx.tip_cents,
      fee_cents: tx.fee_cents,
      payer_clabe: tx.payer_clabe,
      tracking_key: tx.tracking_key,
      charge_id_hint: tx.external_metadata.cuadra_charge_id ?? null,
      concept: null,
    });
    if (out.duplicate) return;
    if (this.d.bankSim) {
      await bankSimCredit(this.d.db, out.merchant_id, `cobro:${this.d.gateway.name}:${tx.id}`, tx.base_cents, "cobro");
    }
    const amount = formatMXN(tx.base_cents);
    if (out.match.matched) {
      const cid = out.match.customer_id;
      const [c] = await this.d.db.select().from(schema.customers).where(eq(schema.customers.id, cid));
      const bal = await ledgerBalance(this.d.db, out.merchant_id, "1200", cid);
      const fav = await ledgerBalance(this.d.db, out.merchant_id, "2100", cid);
      const rest = bal > 0n ? `Te falta ${formatMXN(bal)}.` : fav > 0n ? `Quedas al corriente y con ${formatMXN(fav)} a favor.` : "Quedas al corriente. ¡Gracias!";
      const [store] = await this.d.db.select({ name: schema.merchants.name }).from(schema.merchants).where(eq(schema.merchants.id, this.d.merchantId));
      await this.say(cid, `🧾 Recibo: pagaste ${amount}. ${rest}`, undefined, undefined, {
        name: "cuadra_recibo_fiado",
        params: [store?.name ?? "tu tienda", amount, rest],
      });
      await this.say(
        "comercio",
        `💰 ${c?.name} pagó ${amount} por CoDi${this.d.gateway.simulated ? " (simulado)" : ""}. Se anotó solo: ` +
          (bal > 0n ? `aún te debe ${formatMXN(bal)}.` : "ya no te debe nada."),
      );
      const s = await this.n2bis();
      if (s && s.level !== "ok") await this.say("comercio", `📈 ${s.message}`);
    } else {
      await this.say("comercio", `💰 Llegó un pago de ${amount} que no pude asignar. Quedó en “por identificar” (1300) para revisión.`);
    }
  }

  private reconciling: Promise<ReconResult> | null = null;

  /** Conciliación contra el proveedor de cobro. Una sola corrida a la vez. */
  async reconcileProvider(): Promise<ReconResult> {
    this.reconciling ??= reconcileWithProvider({
      db: this.d.db,
      merchantId: this.d.merchantId,
      gateway: this.d.gateway,
      applyPayment: (tx) => this.applyPayment(tx),
      now: this.d.now,
      say: (body) => this.say("comercio", body),
      log: this.d.log,
    }).finally(() => {
      this.reconciling = null;
    });
    return this.reconciling;
  }

  /** Tope mensual Nivel 2 Bis con los abonos digitales del mes (CDMX). */
  async n2bis() {
    if (this.d.udi === null) return null;
    const digital = await depositsSince(this.d.db, this.d.merchantId, mxPeriodStart(this.d.now(), "month"));
    return n2bisStatus({ udi: this.d.udi, digital_cents: digital, non_digital_cents: 0n });
  }

  // ---------- estado ----------

  async riskFlags() {
    const [r] = await this.d.db.select().from(schema.riskState).where(eq(schema.riskState.merchantId, this.d.merchantId));
    return {
      kill_switch: (r?.killSwitch ?? false) || (await globalKillSwitch(this.d.db)),
      account_frozen: r?.accountFrozen ?? false,
      reconciliation_mismatch: r?.reconciliationMismatch ?? false,
      auditor_veto: false,
    };
  }
}

function confirmButtons(proposalId: string): MessageAction[] {
  return [
    { kind: "confirm", label: "Confirmar", proposal_id: proposalId },
    { kind: "cancel", label: "Cancelar", proposal_id: proposalId },
  ];
}

function describeIntent(i: Intent): string {
  const m = (c: number) => formatMXN(BigInt(c) as Centavos);
  switch (i.kind) {
    case "add_credit":
      return `anotar ${m(i.amount_cents)} a ${i.customer_name}`;
    case "send_reminder":
      return `cobrarle a ${i.customer_name}`;
    case "resend_reminder":
      return i.customer_name ? `reenviarle el cobro a ${i.customer_name}` : "reenviar el último cobro";
    case "payout":
      return `pagar ${m(i.amount_cents)} a ${i.payee_name}`;
    case "query_balance":
      return "consultar saldos";
    case "register_cash_payment":
      return `registrar pago de ${m(i.amount_cents)} de ${i.customer_name}`;
    default:
      return "";
  }
}

/** "el señor joel" → "Señor Joel": sin artículo al inicio y con mayúsculas si vino todo en minúsculas. */
/** Nombre tal como lo escribió el comercio (solo espacios y mayúscula inicial): "La Güera" se queda así. */
function asWritten(raw: string): string {
  const n = raw.trim().replace(/\s+/g, " ").slice(0, 80);
  return n === n.toLowerCase() ? n.replace(/(^|\s)(\p{L})/gu, (_m, s: string, c: string) => s + c.toUpperCase()) : n.charAt(0).toUpperCase() + n.slice(1);
}

/** 5512345678 → "55 1234 5678" (como se dice el número). */
function phoneDisplay(d: string): string {
  return /^\d{10}$/.test(d) ? `${d.slice(0, 2)} ${d.slice(2, 6)} ${d.slice(6)}` : d;
}

/** Qué decir cuando alguien confirma una pregunta que ya no está abierta (otro clic, otra pestaña, WhatsApp). */
function alreadyAnswered(status: string): string {
  if (status === "done") return "Eso ya quedó hecho; no hice nada más.";
  if (status === "rejected") return "Esa pregunta ya se canceló o venció; no hice nada.";
  return "Eso ya está en proceso; en un momento te digo cómo quedó.";
}

function displayName(raw: string): string {
  const n = raw.trim().replace(/^(?:el|la|al|a)\s+/i, "").replace(/\s+/g, " ").slice(0, 80);
  return n === n.toLowerCase() ? n.replace(/(^|\s)(\p{L})/gu, (_m, s: string, c: string) => s + c.toUpperCase()) : n.charAt(0).toUpperCase() + n.slice(1);
}
