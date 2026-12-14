import { RuleInterpreter } from "@cuadra/agents";
import { CreateMandate, PayoutRequest, evaluateOutflow } from "@cuadra/core";
import { DEMO, saveProposal, schema, seedDemo, setProposalStatus } from "@cuadra/db";
import { createTestDb } from "@cuadra/db/testing";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { createStoreRegistry } from "../src/app.js";
import { SimulatedGateway } from "../src/gateway.js";
import { buildServer } from "../src/server.js";
import { panelState } from "../src/state.js";
import { type TimelineProposal, buildOperation, buildSteps, proposalChecks } from "../src/timeline.js";

const NOW = new Date("2026-11-14T17:00:00Z"); // 11:00 en CDMX
const M = DEMO.merchantId;

async function setup(opts: { outflowHours?: readonly [number, number] } = {}) {
  const now = () => new Date(NOW);
  const { db } = await createTestDb();
  await seedDemo(db, NOW);
  const gateway = new SimulatedGateway(db);
  const registry = createStoreRegistry({
    db, liveGateway: gateway, interpreters: [new RuleInterpreter()], verify: async () => false, now, publicUrl: null,
    peyWebhookSecret: null, bankSim: false, udi: null, log: () => {},
    ...(opts.outflowHours ? { outflowHours: opts.outflowHours } : {}),
  });
  const server = buildServer({
    db, registry, liveMerchantId: M, liveGateway: gateway, peyWebhookSecret: null, bankSim: false,
    demoPassword: null, log: () => {},
    portalAuth: { shopCode: null, secureCookies: false, llave: "off", now },
    passkey: { rpID: "localhost", origins: ["http://localhost"], now },
  });
  const [payee] = await db.select().from(schema.payees).where(eq(schema.payees.merchantId, M));
  const payout = PayoutRequest.parse({
    type: "PayoutRequest", merchant_id: M, provenance: "user_direct", payee_id: payee!.id, amount_cents: 120000, concept: "Surtido",
  });
  await saveProposal(db, { id: "pr_pago", actorId: DEMO.ownerId, proposal: payout });
  const store = (await registry.get(M))!;
  /** Doña Lupe con saldo (fiado confirmado), para poder cobrarle. */
  const fiado = async () => {
    await store.service.handleMerchantMessage("Doña Lupe se llevó $100");
    const [p] = await db.select().from(schema.proposals).where(eq(schema.proposals.type, "AddCredit"));
    await store.service.confirm(p!.id);
  };
  return { db, server, store, payee: payee!, payout, fiado };
}

/** Resultado del guard con motivos que traen montos y topes: nada de eso debe salir por el enlace. */
const guardWithCaps = {
  decision: "require_passkey",
  approved_by_passkey: false,
  rules_failed: [
    { rule_id: "R05", effect: "require_passkey", reason: "No hay un permiso vigente que cubra este pago." },
    { rule_id: "R10", effect: "require_passkey", reason: "Fuera del horario de 7:00 a 22:00." },
  ],
  available_note: "Saldo disponible insuficiente ($4,321.00).",
};

describe("GET /api/proposal/:id (enlace público)", () => {
  it("devuelve checks y ya no la decisión cruda (saldos y topes)", async () => {
    const f = await setup();
    await setProposalStatus(f.db, "pr_pago", "awaiting_passkey", guardWithCaps);
    const res = (await f.server.inject({ url: "/api/proposal/pr_pago" })).json();
    expect(Object.keys(res).sort()).toEqual(["checks", "hash", "id", "provenance", "status", "summary", "type"]);
    expect(res.decision).toBeUndefined();
    expect(res.checks).toHaveLength(12);
    for (const c of res.checks) {
      expect(Object.keys(c).sort()).toEqual(["label", "rule_id", "status"]);
      expect(c.label.length).toBeLessThanOrEqual(40);
    }
    const byId = Object.fromEntries(res.checks.map((c: { rule_id: string; status: string }) => [c.rule_id, c.status]));
    expect(byId).toMatchObject({ R01: "ok", R05: "key", R06: "skipped", R07: "skipped", R10: "key", R12: "ok" });
    expect(JSON.stringify(res.checks)).not.toMatch(/\$|4,321|7:00|22:00/);
  });

  it("R10 con horario de todo el día (demo) no dice «en horario»", async () => {
    const f = await setup({ outflowHours: [0, 24] });
    await setProposalStatus(f.db, "pr_pago", "awaiting_passkey", guardWithCaps);
    const res = (await f.server.inject({ url: "/api/proposal/pr_pago" })).json();
    const r10 = res.checks.find((c: { rule_id: string }) => c.rule_id === "R10");
    expect(r10.label).not.toMatch(/horario/i);
  });

  it("sin resultado del guard (p. ej. falla del banco) o de otro tipo: checks null", async () => {
    const f = await setup();
    await setProposalStatus(f.db, "pr_pago", "rejected", { failure_reason: "CLABE 012180015826225713 inválida" });
    const res = (await f.server.inject({ url: "/api/proposal/pr_pago" })).json();
    expect(res.checks).toBeNull();
    expect(JSON.stringify(res)).not.toMatch(/012180015826225713/);
    const mandate = CreateMandate.parse({
      type: "CreateMandate", merchant_id: M, provenance: "user_direct", payee_id: f.payee.id, purpose: "proveedor",
      per_op_cap_cents: 150000, period_cap_cents: 300000, period: "week", valid_days: 90,
    });
    await saveProposal(f.db, { id: "pr_permiso", actorId: DEMO.ownerId, proposal: mandate });
    expect((await f.server.inject({ url: "/api/proposal/pr_permiso" })).json().checks).toBeNull();
  });

  it("cobro al celular: guarda checks junto a planned; en tienda simulada P05 queda «no aplica»", async () => {
    const f = await setup();
    await f.fiado();
    await f.store.service.handleMerchantMessage("Cóbrale a Doña Lupe");
    const [p] = await f.db.select().from(schema.proposals).where(eq(schema.proposals.type, "SendReminder"));
    expect(p!.status).toBe("pending");
    const d = p!.decision as { planned: { mode: string }; checks: Array<{ rule_id: string; status: string }> };
    expect(d.planned.mode).toBe("new");
    expect(d.checks.map((c) => c.rule_id)).toEqual(["P01", "P02", "P03", "P04", "P05", "P06"]);
    expect(d.checks.find((c) => c.rule_id === "P05")!.status).toBe("skipped");
    const res = (await f.server.inject({ url: `/api/proposal/${p!.id}` })).json();
    expect(res.checks).toEqual(d.checks);
    expect(res.decision).toBeUndefined();
  });

  it("sin saldo: P01 en falla y lo demás no se revisó", async () => {
    const f = await setup();
    await f.store.service.handleMerchantMessage("Cóbrale a Doña Lupe");
    const [p] = await f.db.select().from(schema.proposals).where(eq(schema.proposals.type, "SendReminder"));
    expect(p!.status).toBe("rejected");
    const res = (await f.server.inject({ url: `/api/proposal/${p!.id}` })).json();
    expect(res.checks.map((c: { status: string }) => c.status)).toEqual(["fail", "skipped", "skipped", "skipped", "skipped", "skipped"]);
  });

  it("cobro rechazado: los checks van junto a los campos de la política", async () => {
    const f = await setup();
    await f.fiado();
    await f.store.service.handleMerchantMessage("Cóbrale a Doña Lupe");
    const [first] = await f.db.select().from(schema.proposals).where(eq(schema.proposals.type, "SendReminder"));
    await f.store.service.confirm(first!.id);
    // Otra vez enseguida: ya hay una solicitud (o un recordatorio reciente) y se rechaza sin "Confirmar".
    await f.store.service.handleMerchantMessage("Cóbrale a Doña Lupe");
    const rows = await f.db.select().from(schema.proposals).where(eq(schema.proposals.type, "SendReminder"));
    const rejected = rows.find((r) => r.id !== first!.id)!;
    expect(rejected.status).toBe("rejected");
    const d = rejected.decision as { rules_failed: unknown[]; checks: Array<{ rule_id: string; status: string }> };
    expect(Array.isArray(d.rules_failed)).toBe(true);
    expect(d.checks.length).toBeGreaterThanOrEqual(6);
    expect(d.checks.find((c) => c.rule_id === "P05")!.status).toBe("skipped");
    const res = (await f.server.inject({ url: `/api/proposal/${rejected.id}` })).json();
    expect(res.checks).toEqual(d.checks);
  });
});

describe("proposalChecks", () => {
  it("ignora reglas desconocidas y filas mal formadas", () => {
    expect(proposalChecks("PayoutRequest", null)).toBeNull();
    expect(proposalChecks("PayoutRequest", { rules_failed: "x", approved_by_passkey: false })).toBeNull();
    const c = proposalChecks("PayoutRequest", { rules_failed: [{ rule_id: "R99", effect: "deny" }, null], approved_by_passkey: false })!;
    expect(c.every((x) => x.status === "ok")).toBe(true);
    expect(proposalChecks("SendReminder", { checks: [{ rule_id: "P01", label: "x", status: "rara" }] })).toBeNull();
    expect(proposalChecks("SendReminder", { checks: [{ rule_id: "P01", label: "x", status: "ok", extra: "$9" }] })).toEqual([
      { rule_id: "P01", label: "x", status: "ok" },
    ]);
    expect(proposalChecks("AddCredit", { checks: [] })).toBeNull();
  });

  it("ya firmado con la llave (en cola), lo que pedía llave sale como aprobado", () => {
    const d = { decision: "require_passkey", rules_failed: [{ rule_id: "R05", effect: "require_passkey" }], approved_by_passkey: false };
    const st = (status?: string) => proposalChecks("PayoutRequest", d, undefined, status)!.find((c) => c.rule_id === "R05")!.status;
    expect(st("awaiting_passkey")).toBe("key");
    expect(st(undefined)).toBe("key");
    for (const s2 of ["queued", "executing", "done"]) expect(st(s2)).toBe("approved");
    const denied = { decision: "deny", rules_failed: [{ rule_id: "R08", effect: "deny" }], approved_by_passkey: false };
    expect(proposalChecks("PayoutRequest", denied, undefined, "done")!.find((c) => c.rule_id === "R08")!.status).toBe("fail");
  });

  it("cobro rechazado por un cobro abierto: la revisión no sale como «todo bien»", () => {
    const decision = { allow: true, rules_failed: [], open_charge: "ch_1", checks: [
      { rule_id: "P01", label: "Te debe dinero", status: "ok" },
      { rule_id: "COBRO_ABIERTO", label: "Sin otro cobro abierto", status: "fail" },
    ] };
    const s = buildSteps(prop({ type: "SendReminder", status: "rejected", decision }), null, null);
    const checked = s.find((x) => x.key === "checked")!;
    expect(checked.state).toBe("fail");
    expect(proposalChecks("SendReminder", decision)!.map((c) => c.status)).toEqual(["ok", "fail"]);
  });
});

const T0 = new Date("2026-11-14T17:00:00Z");
const T1 = new Date("2026-11-14T17:01:00Z");
const T2 = new Date("2026-11-14T17:02:00Z");
const T3 = new Date("2026-11-14T17:03:00Z");
const prop = (over: Partial<TimelineProposal>): TimelineProposal => ({
  id: "pr_1", type: "PayoutRequest", status: "pending", payload: {}, decision: null, createdAt: T0, updatedAt: T1, ...over,
});
const keys = (s: ReturnType<typeof buildSteps>) => s.map((x) => `${x.key}:${x.state}`);

describe("línea de tiempo (buildSteps / buildOperation)", () => {
  const allowed = { decision: "allow", rules_failed: [], approved_by_passkey: false };
  const needsKey = { decision: "require_passkey", rules_failed: [{ rule_id: "R05", effect: "require_passkey", reason: "x" }], approved_by_passkey: false };
  const denied = { decision: "deny", rules_failed: [{ rule_id: "R08", effect: "deny", reason: "Saldo disponible insuficiente ($1.00)." }], approved_by_passkey: false };

  it("pago con passkey: recibida → revisada (pide tu llave) → falta tu llave", () => {
    const s = buildSteps(prop({ status: "awaiting_passkey", decision: needsKey }), null, null);
    expect(keys(s)).toEqual(["received:ok", "checked:ok", "approved:wait"]);
    expect(s[1]!.label).toBe("Revisada: pide tu llave");
    expect(s[0]!.at).toBe(T0.toISOString());
  });

  it("pago completo: aprobada, enviada al banco y confirmada", () => {
    const s = buildSteps(
      prop({ status: "done", decision: { ...needsKey, approved_by_passkey: true, decision: "allow" } }),
      { usedAt: T1 },
      { status: "confirmed", submittedAt: T2, createdAt: T1, updatedAt: T3 },
    );
    expect(keys(s)).toEqual(["received:ok", "checked:ok", "approved:ok", "sent:ok", "confirmed:ok"]);
    expect(s.map((x) => x.label)).toEqual(["Recibida", "Revisada: pide tu llave", "Aprobada con tu llave", "Enviada al banco", "Confirmada"]);
    expect(s[4]!.at).toBe(T3.toISOString());
  });

  it("pago con permiso: 12 de 12 bien; transferencia pendiente y en camino", () => {
    expect(buildSteps(prop({ status: "queued", decision: allowed }), null, null).map((x) => x.label)).toEqual([
      "Recibida", "Revisada: 12 de 12 bien", "Enviando al banco",
    ]);
    expect(keys(buildSteps(prop({ status: "executing", decision: allowed }), null, { status: "pending", submittedAt: null, createdAt: T1, updatedAt: T1 }))).toEqual([
      "received:ok", "checked:ok", "sent:wait",
    ]);
    expect(keys(buildSteps(prop({ status: "executing", decision: allowed }), null, { status: "sent", submittedAt: T2, createdAt: T1, updatedAt: T2 }))).toEqual([
      "received:ok", "checked:ok", "sent:ok", "confirmed:wait",
    ]);
  });

  it("falla del banco: «No se pudo», sin el motivo crudo", () => {
    const s = buildSteps(
      prop({ status: "rejected", decision: { failure_reason: "CLABE 012180015826225713 rechazada" } }),
      null,
      { status: "failed", submittedAt: T2, createdAt: T1, updatedAt: T3 },
    );
    expect(keys(s)).toEqual(["received:ok", "sent:ok", "failed:fail"]);
    expect(JSON.stringify(s)).not.toMatch(/0121800|rechazada/);
    expect(keys(buildSteps(prop({ status: "rejected" }), null, { status: "returned", submittedAt: null, createdAt: T1, updatedAt: T3 }))).toEqual([
      "received:ok", "failed:fail",
    ]);
  });

  it("guard en contra: revisada no pasó → no se hizo; cancelada por el comercio", () => {
    expect(keys(buildSteps(prop({ status: "rejected", decision: denied }), null, null))).toEqual(["received:ok", "checked:fail", "rejected:fail"]);
    const c = buildSteps(prop({ type: "AddCredit", status: "rejected", decision: { cancelled_by_user: true } }), null, null);
    expect(c.map((x) => x.label)).toEqual(["Recibida", "Cancelada"]);
  });

  it("cobro por CoDi: revisada con sus filas, falta confirmar, enviada al cliente", () => {
    const checks = [
      { rule_id: "P01", label: "a", status: "ok" },
      { rule_id: "P05", label: "b", status: "skipped" },
      { rule_id: "P06", label: "c", status: "ok" },
    ];
    const pending = buildSteps(prop({ type: "SendReminder", status: "pending", decision: { planned: { amount: "8000" }, checks } }), null, null);
    expect(pending.map((x) => x.label)).toEqual(["Recibida", "Revisada: 2 de 2 bien", "Falta que confirmes"]);
    const done = buildSteps(prop({ type: "SendReminder", status: "done", decision: { charge_id: "ch_1" } }), null, null);
    expect(keys(done)).toEqual(["received:ok", "sent:ok"]);
    const unsure = buildSteps(prop({ type: "SendReminder", status: "done", decision: { charge_id: "ch_1", push: "unknown", error: "timeout" } }), null, null);
    expect(keys(unsure)).toEqual(["received:ok", "sent:wait"]);
    expect(JSON.stringify(unsure)).not.toMatch(/timeout/);
    const no = buildSteps(prop({ type: "SendReminder", status: "rejected", decision: { checks: [{ rule_id: "P04", label: "x", status: "fail" }] } }), null, null);
    expect(keys(no)).toEqual(["received:ok", "checked:fail", "rejected:fail"]);
  });

  it("fiado, efectivo, permiso y tanda", () => {
    expect(keys(buildSteps(prop({ type: "AddCredit", status: "done" }), null, null))).toEqual(["received:ok", "done:ok"]);
    expect(keys(buildSteps(prop({ type: "CreateMandate", status: "pending" }), null, null))).toEqual(["received:ok", "approved:wait"]);
    expect(buildSteps(prop({ type: "CreateMandate", status: "pending" }), null, null)[1]!.label).toBe("Falta tu llave");
    expect(keys(buildSteps(prop({ type: "CreateTanda", status: "done" }), { usedAt: T1 }, null))).toEqual(["received:ok", "approved:ok", "done:ok"]);
    expect(keys(buildSteps(prop({ type: "RegisterCashPayment", status: "executing" }), null, null))).toEqual(["received:ok", "sent:wait"]);
  });

  it("buildOperation: etiqueta, monto en centavos y quién", () => {
    const names = { customers: new Map([["c1", "Doña Lupe"]]), payees: new Map([["p1", "Refresquera"]]) };
    const op = (type: string, payload: Record<string, unknown>, decision: unknown = null) =>
      buildOperation(prop({ type, payload, decision, status: "done" }), null, null, names);
    expect(op("PayoutRequest", { payee_id: "p1", amount_cents: 120000 })).toMatchObject({ label: "Pago a proveedor", amount: "120000", who: "Refresquera" });
    expect(op("SendReminder", { customer_id: "c1" }, { planned: { amount: "8000" } })).toMatchObject({ label: "Cobro por CoDi", amount: "8000", who: "Doña Lupe" });
    expect(op("SendReminder", { customer_id: "c1" })).toMatchObject({ amount: null });
    expect(op("AddCredit", { customer_id: "c1", amount_cents: 5000 })).toMatchObject({ label: "Fiado", amount: "5000" });
    expect(op("AddCredit", { customer_id: "c1", amount_cents: 5000, charge_now: true }).label).toBe("Cobro por CoDi");
    expect(op("RegisterCashPayment", { customer_id: "c9", amount_cents: 100 })).toMatchObject({ label: "Abono en efectivo", who: null });
    expect(op("CreateCustomer", { name: "Chela", credit_cents: 3000 })).toMatchObject({ label: "Cliente nuevo", amount: "3000", who: "Chela" });
    expect(op("CreatePayee", { alias: "Bimbo" })).toMatchObject({ label: "Proveedor nuevo", who: "Bimbo" });
    expect(op("CreateMandate", { payee_id: "p1", per_op_cap_cents: 1 })).toMatchObject({ label: "Permiso para pagar", amount: null, who: "Refresquera" });
    expect(op("CreateTanda", { name: "Tanda del mercado" })).toMatchObject({ label: "Tanda", who: "Tanda del mercado" });
    expect(op("Rara", {})).toMatchObject({ label: "Operación", amount: null, who: null });
  });
});

describe("panelState: operations", () => {
  it("últimas 8 operaciones de la tienda, sin consultas, la más nueva primero", async () => {
    const f = await setup();
    await setProposalStatus(f.db, "pr_pago", "awaiting_passkey", guardWithCaps);
    await saveProposal(f.db, {
      id: "pr_q", actorId: DEMO.ownerId,
      proposal: { type: "Query", merchant_id: M, provenance: "user_direct", topic: "saldos" } as never,
    });
    for (let i = 0; i < 9; i++) {
      await saveProposal(f.db, { id: `pr_x${i}`, actorId: DEMO.ownerId, proposal: { ...f.payout, concept: `c${i}` } });
      await f.db.update(schema.proposals).set({ createdAt: new Date(NOW.getTime() + (i + 1) * 60_000) }).where(eq(schema.proposals.id, `pr_x${i}`));
    }
    await f.db.update(schema.proposals).set({ createdAt: new Date(NOW.getTime() + 20 * 60_000) }).where(eq(schema.proposals.id, "pr_pago"));
    const st = await panelState(f.db, M, { gateway: "sim", simulated: true, bankSim: false, now: NOW });
    expect(st.operations).toHaveLength(8);
    expect(st.operations[0]!.id).toBe("pr_pago");
    expect(st.operations[1]!.id).toBe("pr_x8");
    expect(st.operations.some((o) => o.type === "Query")).toBe(false);
    expect(st.operations[0]).toMatchObject({ label: "Pago a proveedor", amount: "120000", who: f.payee.alias, status: "awaiting_passkey" });
    expect(st.operations[0]!.steps.map((s) => s.key)).toEqual(["received", "checked", "approved"]);
    expect(JSON.stringify(st.operations)).not.toMatch(new RegExp(f.payee.clabe));
  });
});

// El guard sigue igual: lo que muestra el enlace sale de su resultado, no lo reemplaza.
it("outflowChecks sobre un resultado real coincide con proposalChecks", () => {
  const r = evaluateOutflow({
    proposal: { type: "PayoutRequest", merchant_id: "m", provenance: "user_direct", payee_id: "p", amount_cents: 1, concept: "x" },
    now: NOW, actor: { phone_verified: true, role: "comercio" }, payee: null, mandate: null, mandate_spent_in_period: 0n,
    merchant: { daily_limit_cents: 10n, spent_today_cents: 0n, max_outflows_per_hour: 5 },
    balances: { operating_1100: 10n, in_transit_2400: 0n, holds: 0n }, reconciliation_ok_today: true, recent_outflows: [],
    risk: { kill_switch: false, account_frozen: false, reconciliation_mismatch: false, auditor_veto: false }, approval: null,
  });
  const c = proposalChecks("PayoutRequest", JSON.parse(JSON.stringify(r)))!;
  expect(c.find((x) => x.rule_id === "R03")!.status).toBe("fail");
  expect(c.find((x) => x.rule_id === "R04")!.status).toBe("skipped");
});
