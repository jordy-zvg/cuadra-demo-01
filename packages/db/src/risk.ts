import { and, desc, eq, gte } from "drizzle-orm";
import type { Db } from "./client.js";
import { lockMerchant } from "./transfers.js";
import { merchants, messages, providerReconciliationRuns, reviewedDiscrepancies, riskActions, riskState, systemState } from "./schema.js";

/** Freno de emergencia: global (todos los comercios) o de un comercio. */
export async function setKillSwitch(db: Db, scope: { global: true } | { merchantId: string }, on: boolean): Promise<void> {
  const now = new Date();
  if ("global" in scope) {
    await db.update(systemState).set({ killSwitch: on, updatedAt: now }).where(eq(systemState.id, true));
    return;
  }
  await db
    .insert(riskState)
    .values({ merchantId: scope.merchantId, killSwitch: on })
    .onConflictDoUpdate({ target: riskState.merchantId, set: { killSwitch: on, updatedAt: now } });
}

/** Si la fila global no existe, se asume freno activado (falla cerrado). */
export async function globalKillSwitch(db: Db): Promise<boolean> {
  const [s] = await db.select({ on: systemState.killSwitch }).from(systemState);
  return s?.on ?? true;
}

/** Quién hace una acción de riesgo y por qué: obligatorio, queda en risk_actions. */
export interface RiskActor {
  by: string;
  reason: string;
}

export class RiskActionError extends Error {}

function checkActor(a: RiskActor): RiskActor {
  const by = a.by.trim().slice(0, 80);
  const reason = a.reason.trim().slice(0, 500);
  if (by.length < 2) throw new RiskActionError("Falta quién lo hace (--por).");
  if (reason.length < 5) throw new RiskActionError("Falta el motivo (--motivo), en una frase.");
  return { by, reason };
}

/** Ventana de corridas de conciliación que se dan por revisadas al descongelar (la conciliación mira 7 días). */
const REVIEW_WINDOW_MS = 8 * 24 * 60 * 60_000;

/**
 * Descongela las salidas de un comercio después de revisar la diferencia. Las diferencias de las corridas
 * con el proveedor de los últimos 8 días quedan marcadas como revisadas (no vuelven a congelar); una
 * diferencia nueva sí congela otra vez. Queda registro de quién, por qué y qué se revisó, y un aviso en
 * los mensajes del comercio. No toca el ledger ni mueve dinero.
 */
export async function releaseReconciliationFreeze(
  db: Db,
  merchantId: string,
  actor: RiskActor,
  now: Date,
): Promise<{ wasFrozen: boolean; reviewed: number; actionId: number }> {
  const a = checkActor(actor);
  return db.transaction(async (tx) => {
    const [m] = await tx.select({ id: merchants.id }).from(merchants).where(eq(merchants.id, merchantId));
    if (!m) throw new RiskActionError(`No existe el comercio ${merchantId}.`);
    await lockMerchant(tx, merchantId);
    const [r] = await tx.select().from(riskState).where(eq(riskState.merchantId, merchantId));
    const runs = await tx
      .select()
      .from(providerReconciliationRuns)
      .where(and(eq(providerReconciliationRuns.merchantId, merchantId), eq(providerReconciliationRuns.ok, false), gte(providerReconciliationRuns.runAt, new Date(now.getTime() - REVIEW_WINDOW_MS))))
      .orderBy(desc(providerReconciliationRuns.runAt));
    const seen = new Map<string, { provider: string; kind: string; transaction_id: string; detail: string }>();
    for (const run of runs) for (const d of run.discrepancies) {
      const key = `${run.provider}|${d.transaction_id}|${d.kind}`;
      if (!seen.has(key)) seen.set(key, { provider: run.provider, kind: d.kind, transaction_id: d.transaction_id, detail: d.detail });
    }
    const reviewed = [...seen.values()];
    const [act] = await tx
      .insert(riskActions)
      .values({ merchantId, action: "descongelar", byName: a.by, reason: a.reason, reviewed, createdAt: now })
      .returning({ id: riskActions.id });
    for (const d of reviewed) {
      await tx
        .insert(reviewedDiscrepancies)
        .values({ merchantId, provider: d.provider, transactionId: d.transaction_id, kind: d.kind, actionId: act!.id, reviewedAt: now })
        .onConflictDoNothing();
    }
    await tx
      .insert(riskState)
      .values({ merchantId, reconciliationMismatch: false })
      .onConflictDoUpdate({ target: riskState.merchantId, set: { reconciliationMismatch: false, updatedAt: now } });
    await tx.insert(messages).values({
      merchantId, thread: "comercio", direction: "out", createdAt: now,
      body: `✅ Se descongelaron las salidas después de revisar la diferencia con el banco. Lo hizo ${a.by}: ${a.reason}`,
    });
    return { wasFrozen: !!r?.reconciliationMismatch, reviewed: reviewed.length, actionId: act!.id };
  });
}

/** Freno de emergencia de un comercio (detiene sus salidas), con registro de quién y por qué. */
export async function setMerchantKillSwitch(db: Db, merchantId: string, on: boolean, actor: RiskActor, now: Date): Promise<{ actionId: number }> {
  const a = checkActor(actor);
  const [m] = await db.select({ id: merchants.id }).from(merchants).where(eq(merchants.id, merchantId));
  if (!m) throw new RiskActionError(`No existe el comercio ${merchantId}.`);
  await setKillSwitch(db, { merchantId }, on);
  const [act] = await db
    .insert(riskActions)
    .values({ merchantId, action: on ? "frenar" : "soltar_freno", byName: a.by, reason: a.reason, createdAt: now })
    .returning({ id: riskActions.id });
  await db.insert(messages).values({
    merchantId, thread: "comercio", direction: "out", createdAt: now,
    body: on
      ? `⛔ Se activó el freno de emergencia: no sale ningún pago a proveedores. Los cobros siguen funcionando. Lo hizo ${a.by}: ${a.reason}`
      : `✅ Se quitó el freno de emergencia: los pagos a proveedores vuelven a funcionar. Lo hizo ${a.by}: ${a.reason}`,
  });
  return { actionId: act!.id };
}

/** Claves "transacción|tipo" ya revisadas de un comercio con un proveedor. */
export async function reviewedDiscrepancyKeys(db: Db, merchantId: string, provider: string): Promise<Set<string>> {
  const rows = await db
    .select({ tx: reviewedDiscrepancies.transactionId, kind: reviewedDiscrepancies.kind })
    .from(reviewedDiscrepancies)
    .where(and(eq(reviewedDiscrepancies.merchantId, merchantId), eq(reviewedDiscrepancies.provider, provider)));
  return new Set(rows.map((r) => `${r.tx}|${r.kind}`));
}
