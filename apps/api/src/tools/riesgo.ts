/**
 * Acciones de riesgo sin tocar SQL. Se corre donde esté DATABASE_URL (p. ej. la consola del servicio
 * en Railway):
 *
 *   pnpm --filter @cuadra/api riesgo estado [<comercio>]
 *   pnpm --filter @cuadra/api riesgo descongelar <comercio> --por "Nombre" --motivo "Qué se revisó"
 *   pnpm --filter @cuadra/api riesgo frenar <comercio> --por "Nombre" --motivo "Por qué"
 *   pnpm --filter @cuadra/api riesgo soltar-freno <comercio> --por "Nombre" --motivo "Por qué"
 *
 * Cada acción queda en risk_actions (quién, por qué y qué diferencias se dieron por revisadas) y el
 * comercio la ve en sus avisos. No toca el ledger ni mueve dinero.
 */
import {
  RiskActionError,
  type RiskActor,
  releaseReconciliationFreeze,
  schema,
  setMerchantKillSwitch,
} from "@cuadra/db";
import { connectPostgres } from "@cuadra/db/node";
import { desc, eq, or } from "drizzle-orm";

const USO = `Uso:
  riesgo estado [<comercio>]
  riesgo descongelar <comercio> --por "Nombre" --motivo "Qué se revisó"
  riesgo frenar <comercio> --por "Nombre" --motivo "Por qué"
  riesgo soltar-freno <comercio> --por "Nombre" --motivo "Por qué"`;

/** Lee --por y --motivo; el resto son argumentos posicionales. */
export function parseArgs(argv: string[]): { pos: string[]; actor: RiskActor } {
  const pos: string[] = [];
  let by = "";
  let reason = "";
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === "--por") by = argv[++i] ?? "";
    else if (a === "--motivo") reason = argv[++i] ?? "";
    else pos.push(a);
  }
  return { pos, actor: { by, reason } };
}

async function main(): Promise<void> {
  const { pos, actor } = parseArgs(process.argv.slice(2));
  const [cmd, merchantId] = pos;
  if (!cmd) { console.log(USO); return; }
  const url = process.env.DATABASE_URL;
  if (!url) throw new RiskActionError("Falta DATABASE_URL.");
  const { db, pool } = await connectPostgres(url);
  try {
    const now = new Date();
    if (cmd === "estado") {
      const rows = await db
        .select({ id: schema.merchants.id, name: schema.merchants.name, live: schema.merchants.livePayments, frozen: schema.riskState.reconciliationMismatch, kill: schema.riskState.killSwitch })
        .from(schema.riskState)
        .innerJoin(schema.merchants, eq(schema.merchants.id, schema.riskState.merchantId))
        .where(merchantId ? eq(schema.merchants.id, merchantId) : or(eq(schema.riskState.reconciliationMismatch, true), eq(schema.riskState.killSwitch, true)));
      if (!rows.length) console.log(merchantId ? `Sin estado de riesgo para ${merchantId} (todo normal).` : "Ningún comercio congelado ni frenado.");
      for (const r of rows) console.log(`${r.id} · ${r.name}${r.live ? " (en vivo)" : ""} · congelado: ${r.frozen ? "sí" : "no"} · freno: ${r.kill ? "sí" : "no"}`);
      if (merchantId) {
        const acts = await db.select().from(schema.riskActions).where(eq(schema.riskActions.merchantId, merchantId)).orderBy(desc(schema.riskActions.createdAt)).limit(5);
        for (const a of acts) console.log(`  ${a.createdAt.toISOString()} ${a.action} por ${a.byName}: ${a.reason}`);
      }
      return;
    }
    if (!merchantId) throw new RiskActionError(`Falta el comercio.\n${USO}`);
    if (cmd === "descongelar") {
      const r = await releaseReconciliationFreeze(db, merchantId, actor, now);
      console.log(`${r.wasFrozen ? "Descongelado" : "No estaba congelado; quedó registrado igual"}. Diferencias dadas por revisadas: ${r.reviewed}. Acción #${r.actionId}.`);
    } else if (cmd === "frenar" || cmd === "soltar-freno") {
      const r = await setMerchantKillSwitch(db, merchantId, cmd === "frenar", actor, now);
      console.log(`${cmd === "frenar" ? "Freno activado" : "Freno quitado"}. Acción #${r.actionId}.`);
    } else {
      throw new RiskActionError(`No conozco «${cmd}».\n${USO}`);
    }
  } finally {
    await pool.end();
  }
}

if (process.argv[1]?.endsWith("riesgo.ts")) {
  main().catch((e) => {
    console.error(e instanceof RiskActionError ? e.message : e);
    process.exit(1);
  });
}
