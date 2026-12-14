import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  type Check,
  type GuardInput,
  type GuardResult,
  type Mandate,
  OUTFLOW_CHECK_LABELS,
  OUTFLOW_R10_ALL_DAY_LABEL,
  OUTFLOW_RULE_IDS,
  OutflowProposal,
  REMINDER_CHECK_LABELS,
  type RuleFailure,
  type RuleId,
  evaluateOutflow,
  evaluateReminder,
  evaluateResend,
  outflowChecks,
  proposalHash,
  reminderChecks,
} from "../src/index.js";

const at = (hhmm: string, day = "2026-11-14") => new Date(`${day}T${hhmm}:00-06:00`);
const NOW = at("12:00");
const CLABE = "032180000118359719";
const proposal = { type: "PayoutRequest", merchant_id: "m1", provenance: "user_direct", payee_id: "p1", amount_cents: 150000, concept: "Refrescos" };
const mandate: Mandate = {
  id: "md1", merchant_id: "m1", payee_id: "p1", purpose: "proveedor",
  per_op_cap_cents: 200000n, period_cap_cents: 500000n, period: "week",
  valid_from: at("00:00", "2026-11-01"), valid_until: at("00:00", "2026-12-01"),
  revoked_at: null, signature_valid: true,
};
const noRisk = { kill_switch: false, account_frozen: false, reconciliation_mismatch: false, auditor_veto: false };
function input(over: Partial<GuardInput> = {}): GuardInput {
  return {
    proposal,
    now: NOW,
    actor: { phone_verified: true, role: "comercio" },
    payee: { id: "p1", merchant_id: "m1", clabe: CLABE, whitelisted: true, holder_validated: true, created_at: at("12:00", "2026-11-01") },
    mandate,
    mandate_spent_in_period: 0n,
    merchant: { daily_limit_cents: 1000000n, spent_today_cents: 0n, max_outflows_per_hour: 5 },
    balances: { operating_1100: 500000n, in_transit_2400: 0n, holds: 0n },
    reconciliation_ok_today: true,
    recent_outflows: [],
    risk: noRisk,
    approval: null,
    ...over,
  };
}
const statuses = (c: Check[]) => Object.fromEntries(c.map((x) => [x.rule_id, x.status]));
const notOk = (c: Check[]) => c.filter((x) => x.status !== "ok" && x.status !== "skipped").map((x) => x.rule_id);

describe("outflowChecks", () => {
  it("una fila por regla, en orden, con etiquetas fijas y cortas", () => {
    const c = outflowChecks(evaluateOutflow(input()));
    expect(c.map((x) => x.rule_id)).toEqual(OUTFLOW_RULE_IDS);
    expect(c.every((x) => x.status === "ok")).toBe(true);
    for (const l of [...Object.values(OUTFLOW_CHECK_LABELS), OUTFLOW_R10_ALL_DAY_LABEL]) {
      expect(l.length).toBeLessThanOrEqual(40);
      expect(l).not.toMatch(/\d{4,}|\$/);
    }
  });

  it("require_passkey → passkey; deny → fail (deny gana en la misma regla)", () => {
    const r = evaluateOutflow(input({ mandate: null }));
    expect(statuses(outflowChecks(r)).R05).toBe("key");
    const both: GuardResult = {
      decision: "deny",
      approved_by_passkey: false,
      rules_failed: [
        { rule_id: "R07", effect: "require_passkey", reason: "x" },
        { rule_id: "R07", effect: "deny", reason: "y" },
      ],
    };
    expect(statuses(outflowChecks(both)).R07).toBe("fail");
  });

  it("aprobada con passkey → approved", () => {
    const p = OutflowProposal.parse(proposal);
    const r = evaluateOutflow(
      input({ mandate: null, approval: { proposal_hash: proposalHash(p), signature_valid: true, expires_at: new Date(NOW.getTime() + 60_000), used: false } }),
    );
    expect(r.approved_by_passkey).toBe(true);
    const s = statuses(outflowChecks(r));
    expect(s.R05).toBe("approved");
    expect(s.R06).toBe("skipped");
    expect(s.R07).toBe("skipped");
  });

  it("R01 falla: todo se omite salvo R12 (de R11 solo cuenta si falló por datos bancarios)", () => {
    const r = evaluateOutflow(input({ proposal: { ...proposal, amount_cents: -1, clabe: CLABE }, risk: { ...noRisk, kill_switch: true } }));
    const s = statuses(outflowChecks(r));
    expect(s.R01).toBe("fail");
    expect(s.R11).toBe("fail");
    expect(s.R12).toBe("fail");
    for (const id of ["R02", "R03", "R04", "R05", "R06", "R07", "R08", "R09", "R10"]) expect(s[id]).toBe("skipped");
    const clean = statuses(outflowChecks(evaluateOutflow(input({ proposal: { ...proposal, amount_cents: 0 } }))));
    // Con R01 el guard no revisa la procedencia: R11 no se afirma como «bien».
    expect(clean.R11).toBe("skipped");
    expect(clean.R12).toBe("ok");
  });

  it("R03 falla → R04 omitida; R05 falla → R06 y R07 omitidas salvo que R07 falle (tope diario)", () => {
    const s = statuses(outflowChecks(evaluateOutflow(input({ payee: null, mandate: null }))));
    expect(s.R03).toBe("fail");
    expect(s.R04).toBe("skipped");
    expect(s.R06).toBe("skipped");
    expect(s.R07).toBe("skipped");
    const daily = statuses(outflowChecks(evaluateOutflow(input({ mandate: null, merchant: { daily_limit_cents: 1n, spent_today_cents: 0n, max_outflows_per_hour: 5 } }))));
    expect(daily.R07).toBe("fail");
    expect(daily.R06).toBe("skipped");
  });

  it("R10: no dice «en horario» cuando el horario es todo el día", () => {
    const r = evaluateOutflow(input());
    expect(outflowChecks(r)[9]!.label).toBe(OUTFLOW_CHECK_LABELS.R10);
    expect(outflowChecks(r, { outflow_hours: [7, 22] })[9]!.label).toBe(OUTFLOW_CHECK_LABELS.R10);
    expect(outflowChecks(r, { outflow_hours: [0, 24] })[9]!.label).toBe(OUTFLOW_R10_ALL_DAY_LABEL);
    // Horario inválido: rige el normal (igual que el guard).
    expect(outflowChecks(r, { outflow_hours: [-5, 99] })[9]!.label).toBe(OUTFLOW_CHECK_LABELS.R10);
  });

  it("propiedad: las filas que no son ok ni omitidas son exactamente las reglas que fallaron", () => {
    const failure = fc.record({
      rule_id: fc.constantFrom(...OUTFLOW_RULE_IDS),
      effect: fc.constantFrom("deny" as const, "require_passkey" as const),
      reason: fc.constant("motivo"),
    });
    fc.assert(
      fc.property(fc.array(failure, { maxLength: 15 }), fc.boolean(), (fails: RuleFailure[], approved) => {
        const hasDeny = fails.some((f) => f.effect === "deny");
        const r: GuardResult = {
          decision: hasDeny ? "deny" : fails.length > 0 && !approved ? "require_passkey" : "allow",
          rules_failed: fails,
          approved_by_passkey: !hasDeny && approved && fails.length > 0,
        };
        const c = outflowChecks(r);
        expect(c).toHaveLength(12);
        expect(new Set(notOk(c))).toEqual(new Set(fails.map((f) => f.rule_id)));
        for (const x of c) {
          const mine = fails.filter((f) => f.rule_id === (x.rule_id as RuleId));
          if (mine.some((f) => f.effect === "deny")) expect(x.status).toBe("fail");
          else if (mine.length > 0) expect(x.status).toBe(r.approved_by_passkey ? "approved" : "key");
        }
      }),
    );
  });

  it("propiedad: con entradas reales del guard también se cumple", () => {
    fc.assert(
      fc.property(
        fc.record({
          phone: fc.boolean(),
          payee: fc.boolean(),
          mandate: fc.boolean(),
          amount: fc.integer({ min: -10, max: 900000 }),
          balance: fc.bigInt({ min: 0n, max: 1000000n }),
          kill: fc.boolean(),
          third: fc.boolean(),
          hour: fc.constantFrom("03:00", "12:00", "23:00"),
        }),
        (v) => {
          const r = evaluateOutflow(
            input({
              proposal: { ...proposal, amount_cents: v.amount, provenance: v.third ? "third_party_content" : "user_direct" },
              actor: { phone_verified: v.phone, role: "comercio" },
              ...(v.payee ? {} : { payee: null }),
              ...(v.mandate ? {} : { mandate: null }),
              balances: { operating_1100: v.balance, in_transit_2400: 0n, holds: 0n },
              risk: { ...noRisk, kill_switch: v.kill },
              now: at(v.hour),
            }),
          );
          expect(new Set(notOk(outflowChecks(r)))).toEqual(new Set(r.rules_failed.map((f) => f.rule_id)));
        },
      ),
    );
  });
});

describe("reminderChecks", () => {
  const ok = {
    now: at("10:00"), ledger_balance: 8000n, amount: 8000n, last_reminder_at: null, opt_in: true,
    template_id: "cobro_amable", approved_template_ids: ["cobro_amable"],
  };

  it("P01..P06 en orden; todo bien", () => {
    const c = reminderChecks(evaluateReminder(ok));
    expect(c.map((x) => x.rule_id)).toEqual(["P01", "P02", "P03", "P04", "P05", "P06"]);
    expect(c.every((x) => x.status === "ok")).toBe(true);
    for (const l of Object.values(REMINDER_CHECK_LABELS)) expect(l.length).toBeLessThanOrEqual(40);
  });

  it("falla → fail; skipped marca lo que no aplica, pero una falla se sigue viendo", () => {
    const s = statuses(reminderChecks(evaluateReminder({ ...ok, opt_in: false }), { skipped: ["P06"] }));
    expect(s.P05).toBe("fail");
    expect(s.P06).toBe("skipped");
    const sim = statuses(reminderChecks(evaluateReminder(ok), { skipped: ["P05"] }));
    expect(sim.P05).toBe("skipped");
    expect(statuses(reminderChecks(evaluateReminder({ ...ok, opt_in: false }), { skipped: ["P05"] })).P05).toBe("fail");
  });

  it("reenvío: agrega P07 y P08, y P03 no aplica", () => {
    const blocked = evaluateReminder({ ...ok, last_reminder_at: at("09:00") });
    const resend = evaluateResend(blocked, { last_charge: { status: "expired", channel: "codi_pn" }, resends_in_cycle: 0 });
    const c = reminderChecks(blocked, { resend });
    expect(c.map((x) => x.rule_id)).toEqual(["P01", "P02", "P03", "P04", "P05", "P06", "P07", "P08"]);
    const s = statuses(c);
    expect(s.P03).toBe("skipped");
    expect(s.P07).toBe("ok");
    const no = statuses(reminderChecks(blocked, { resend: evaluateResend(blocked, { last_charge: null, resends_in_cycle: 3 }) }));
    expect(no.P07).toBe("fail");
    expect(no.P08).toBe("fail");
    // Sin reenvío, P03 se ve como falla.
    expect(statuses(reminderChecks(blocked)).P03).toBe("fail");
  });

  it("propiedad: las filas en falla son exactamente las reglas que fallaron", () => {
    fc.assert(
      fc.property(fc.subarray(["P01", "P02", "P03", "P04", "P05", "P06"]), (ids) => {
        const d = { allow: ids.length === 0, rules_failed: ids.map((rule_id) => ({ rule_id, reason: "x" })) };
        expect(new Set(notOk(reminderChecks(d)))).toEqual(new Set(ids));
      }),
    );
  });
});
