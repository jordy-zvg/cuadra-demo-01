/**
 * Personas y tiendas (decisión 14-nov-2026). Cada persona se identifica por su celular y es dueña
 * de su propia tienda (libreta): solo ve sus clientes, sus deudas y sus cobros. Si otra tienda la
 * tiene como cliente (mismo celular), ve lo que le debe a esa tienda y nada más.
 */
import { randomUUID } from "node:crypto";
import { and, eq, like, ne } from "drizzle-orm";
import { Proposal, abonoIdentificado, clabeCheckDigit, fiado, recipientOf } from "@cuadra/core";
import { saveProposal } from "./proposals-repo.js";
import { bankSimCredit } from "./bank-sim.js";
import { realPhone10 } from "./charges.js";
import type { Db } from "./client.js";
import { ledgerBalance, postEntries } from "./ledger-repo.js";
import { approvals, charges, customers, merchants, merchantUsers, passkeyCredentials, portalAccounts, proposals, riskState, tandaCharges, tandaMembers, tandas } from "./schema.js";

export interface StoreRef {
  merchantId: string;
  ownerId: string;
}

/** Topes de una tienda nueva (los mismos que la demo). */
const NEW_STORE_DAILY_LIMIT_CENTS = 2_000_000n;
const NEW_STORE_MAX_OUTFLOWS_PER_HOUR = 10;

/** Dueño (rol comercio) de una tienda. */
export async function storeOwner(db: Db, merchantId: string): Promise<{ id: string; phone: string; phoneVerified: boolean } | null> {
  const [u] = await db
    .select({ id: merchantUsers.id, phone: merchantUsers.phone, phoneVerified: merchantUsers.phoneVerified })
    .from(merchantUsers)
    .where(and(eq(merchantUsers.merchantId, merchantId), eq(merchantUsers.role, "comercio")))
    .orderBy(merchantUsers.createdAt)
    .limit(1);
  return u ?? null;
}

/** Tienda cuyo dueño tiene este celular (10 dígitos), si existe. */
export async function storeOfPhone(db: Db, phone10: string): Promise<StoreRef | null> {
  if (!/^\d{10}$/.test(phone10)) return null;
  const rows = await db
    .select({ id: merchantUsers.id, merchantId: merchantUsers.merchantId, phone: merchantUsers.phone, createdAt: merchantUsers.createdAt })
    .from(merchantUsers)
    .where(and(eq(merchantUsers.role, "comercio"), like(merchantUsers.phone, `%${phone10}`)))
    .orderBy(merchantUsers.createdAt);
  const u = rows.find((r) => realPhone10(r.phone) === phone10);
  return u ? { merchantId: u.merchantId, ownerId: u.id } : null;
}

/** Crea una tienda vacía con su dueño. El celular aún no está verificado (no hay WhatsApp de por medio). */
export async function createStore(db: Db, s: { ownerName: string; phone10: string; now: Date }): Promise<StoreRef> {
  const merchantId = `m_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const ownerId = `u_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const first = s.ownerName.trim().split(/\s+/)[0] || "ti";
  await db.transaction(async (tx) => {
    await tx.insert(merchants).values({
      id: merchantId,
      name: `La tienda de ${first}`.slice(0, 80),
      dailyLimitCents: NEW_STORE_DAILY_LIMIT_CENTS,
      maxOutflowsPerHour: NEW_STORE_MAX_OUTFLOWS_PER_HOUR,
      livePayments: false,
      createdAt: s.now,
    });
    await tx.insert(riskState).values({ merchantId });
    await tx.insert(merchantUsers).values({ id: ownerId, merchantId, phone: `+52${s.phone10}`, phoneVerified: false, role: "comercio", createdAt: s.now });
  });
  return { merchantId, ownerId };
}

/** La tienda de esta persona: la que ya tiene (p. ej. el dueño de la demo) o una nueva. */
export async function storeForPerson(db: Db, s: { ownerName: string; phone10: string; now: Date }): Promise<StoreRef> {
  return (await storeOfPhone(db, s.phone10)) ?? createStore(db, s);
}

/** Los 10 dígitos guardados (con o sin +52), sin exigir que sea un celular real: solo para comparar registros propios. */
function stored10(phone: string): string | null {
  return /^(?:52)?(\d{10})$/.exec(phone.replace(/\D/g, ""))?.[1] ?? null;
}

/**
 * Cuentas de antes (todas colgaban de la tienda de demo): cada una pasa a su propia tienda, salvo
 * la del dueño. Incluye las de números ficticios (empiezan con 0): nunca se quedan en una tienda
 * ajena. Idempotente; se corre al arrancar. Devuelve cuántas cuentas cambiaron de tienda.
 */
export async function assignAccountStores(db: Db, now: Date): Promise<number> {
  const accounts = await db.select().from(portalAccounts);
  let moved = 0;
  for (const a of accounts) {
    const phone10 = stored10(a.phone);
    if (!phone10) continue;
    const owner = await storeOwner(db, a.merchantId);
    if (owner && stored10(owner.phone) === phone10) continue;
    const store = await storeForPerson(db, { ownerName: a.name, phone10, now });
    if (store.merchantId === a.merchantId) continue;
    await db.update(portalAccounts).set({ merchantId: store.merchantId }).where(eq(portalAccounts.id, a.id));
    moved++;
  }
  return moved;
}

export interface DebtView {
  merchant_name: string;
  owes_cents: bigint;
  credit_cents: bigint;
  open_charge: { reference: string; amount_cents: bigint | null; channel: string | null; expires_at: Date | null } | null;
}

/**
 * Lo que esta persona le debe a otras tiendas: solo las relaciones donde la tienda la registró como
 * cliente con este celular. Nunca devuelve otros clientes ni datos de la tienda más allá del nombre.
 */
export async function debtsOfPhone(db: Db, phone10: string, ownMerchantId: string | null): Promise<DebtView[]> {
  if (!/^\d{10}$/.test(phone10)) return [];
  const rows = await db
    .select({ id: customers.id, merchantId: customers.merchantId, phone: customers.phone, merchantName: merchants.name })
    .from(customers)
    .innerJoin(merchants, eq(merchants.id, customers.merchantId))
    // Las tiendas de ejemplo se abren sin verificar a nadie: nunca le muestran deudas a una persona real.
    .where(and(like(customers.phone, `%${phone10}`), eq(merchants.sample, false), ownMerchantId ? ne(customers.merchantId, ownMerchantId) : undefined));
  const out: DebtView[] = [];
  for (const r of rows) {
    if (realPhone10(r.phone) !== phone10) continue;
    const owes = await ledgerBalance(db, r.merchantId, "1200", r.id);
    const credit = await ledgerBalance(db, r.merchantId, "2100", r.id);
    const [open] = await db
      .select({ reference: charges.reference, amountCents: charges.amountCents, channel: charges.channel, expiresAt: charges.expiresAt })
      .from(charges)
      .where(and(eq(charges.customerId, r.id), eq(charges.merchantId, r.merchantId), eq(charges.status, "open")))
      .orderBy(charges.createdAt)
      .limit(1);
    out.push({
      merchant_name: r.merchantName,
      owes_cents: owes,
      credit_cents: credit,
      open_charge: open ? { reference: open.reference, amount_cents: open.amountCents, channel: open.channel, expires_at: open.expiresAt } : null,
    });
  }
  return out.sort((a, b) => (b.owes_cents > a.owes_cents ? 1 : b.owes_cents < a.owes_cents ? -1 : a.merchant_name.localeCompare(b.merchant_name)));
}

/**
 * Tienda de ejemplo (decisión 7-dic-2026): para que el jurado o cualquier visitante pruebe Cuadra sin
 * WhatsApp. Cada visita recibe una tienda nueva (nadie pisa la de otro), siempre simulada
 * (livePayments=false: nunca llega a pey en vivo) y con celulares ficticios que empiezan con 0, a los
 * que nunca se les envía nada; el dueño queda sin verificar, así que ningún canal entrega mensajes.
 */
export async function createSampleStore(db: Db, now: Date): Promise<StoreRef & { phone10: string }> {
  const fake = () => `0${String(Math.floor(Math.random() * 1e9)).padStart(9, "0")}`;
  const phone10 = fake();
  const ref = await createStore(db, { ownerName: "Invitado", phone10, now });
  await db.update(merchants).set({ name: "Tienda de ejemplo", sample: true }).where(eq(merchants.id, ref.merchantId));
  const id = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const people = [
    { name: "Doña Lupe", fiado: [18_500n], paid: false },
    { name: "Beto Ramírez", fiado: [8_000n], paid: false },
    { name: "Chela Gómez", fiado: [15_000n], paid: true },
  ];
  const yesterday = new Date(now.getTime() - 26 * 3600_000);
  for (const p of people) {
    const cid = id("c");
    await db.insert(customers).values({ id: cid, merchantId: ref.merchantId, name: p.name, phone: `+52${fake()}`, optIn: true, createdAt: yesterday });
    let n = 0;
    for (const amount of p.fiado) {
      n++;
      const key = `sample:${ref.merchantId}:${cid}:${n}`;
      await postEntries(db, [fiado({ merchant_id: ref.merchantId, idempotency_key: `${key}:fiado`, amount, customer_id: cid, memo: "Fiado" })]);
      if (p.paid) {
        await postEntries(db, [
          abonoIdentificado({
            merchant_id: ref.merchantId, idempotency_key: `${key}:abono`, amount, customer_id: cid, customer_balance: amount, memo: "Abono CoDi (ejemplo)",
          }),
        ]);
        // El banco simulado recibe el mismo abono: así la cuenta operativa (1100) cuadra con él y la
        // conciliación no congela las salidas de la tienda de ejemplo.
        await bankSimCredit(db, ref.merchantId, `${key}:abono`, amount, "cobro");
      }
    }
  }
  await createSampleTanda(db, ref, fake, now);
  return { ...ref, phone10 };
}

/**
 * Credencial de la aprobación de una tanda de ejemplo: no hay passkey detrás (llave pública vacía y dueño
 * sin verificar, así que no sirve para aprobar ningún pago). verifyTandaIntegrity la acepta solo para la
 * tanda de esa misma tienda y solo si TandaFlow lo permite (tienda de ejemplo con cobro simulado).
 */
export const sampleCredentialId = (merchantId: string) => `sample:${merchantId}`;

/**
 * Tanda de ejemplo (8-dic-2026): 4 integrantes con celulares ficticios y CLABEs de prueba, ronda 1 ya
 * pagada y lista para cobrar la ronda 2. Tiene su propuesta CreateTanda con hash real (los integrantes
 * se siguen comparando antes de cada ronda); lo único que no tiene es firma con passkey, porque la tienda
 * de ejemplo no tiene dueño verificado. La aprobación queda marcada como de ejemplo y TandaFlow solo la
 * acepta en una tienda de ejemplo con cobro simulado.
 */
async function createSampleTanda(db: Db, ref: StoreRef, fake: () => string, now: Date): Promise<void> {
  const uid = (p: string) => `${p}_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
  const clabe = (first17: string) => first17 + clabeCheckDigit(first17);
  const members = [
    { name: "Rosa Martínez", clabe: clabe("00218000000000011") },
    { name: "Juan Pérez", clabe: clabe("01218000000000022") },
    { name: "Lucía Gómez", clabe: clabe("01418000000000033") },
    { name: "Tere Ramos", clabe: clabe("07218000000000044") },
  ].map((m) => ({ ...m, phone: fake() }));
  const contribution = 50_000n;
  const proposal = Proposal.parse({
    merchant_id: ref.merchantId, provenance: "user_direct", type: "CreateTanda",
    name: "Tanda del mercado", contribution_cents: contribution, period: "week", members,
  });
  const pid = uid("pr");
  const saved = await saveProposal(db, { id: pid, actorId: ref.ownerId, proposal });
  await db.update(proposals).set({ status: "done", updatedAt: now }).where(eq(proposals.id, pid));
  const credentialId = sampleCredentialId(ref.merchantId);
  await db.insert(passkeyCredentials).values({ id: credentialId, merchantUserId: ref.ownerId, publicKey: new Uint8Array(0), createdAt: now });
  const aid = uid("apr_sample");
  await db.insert(approvals).values({
    id: aid, merchantId: ref.merchantId, proposalId: pid, proposalHash: saved.proposalHash,
    credentialId, assertion: {}, createdAt: now, expiresAt: now, usedAt: now,
  });
  const tandaId = uid("tnd");
  const weekAgo = new Date(now.getTime() - 7 * 24 * 3600_000);
  await db.insert(tandas).values({
    id: tandaId, merchantId: ref.merchantId, name: "Tanda del mercado", contributionCents: contribution, period: "week",
    membersCount: members.length, proposalId: pid, approvalId: aid, currentRound: 1, status: "active", createdAt: weekAgo,
  });
  await db.insert(tandaMembers).values(members.map((m, i) => ({
    tandaId, position: i + 1, name: m.name, phone: m.phone, clabe: m.clabe,
    // Cuenta simulada ya activa: en la tienda de ejemplo no hay alta real en pey.
    bankAccountId: `sample_ba_${i + 1}`, bankAccountStatus: "ACTIVE",
  })));
  // Ronda 1 ya completa: le tocó a Rosa y los otros tres pagaron.
  const recipient = recipientOf(1, members.length);
  for (let payer = 1; payer <= members.length; payer++) {
    if (payer === recipient) continue;
    await db.insert(tandaCharges).values({
      id: uid("tch"), tandaId, round: 1, payerPosition: payer, recipientPosition: recipient, amountCents: contribution,
      provider: "simulado", status: "paid", transactionId: `sample:${tandaId}:1:${payer}`, paidCents: contribution,
      createdAt: weekAgo, paidAt: new Date(weekAgo.getTime() + 3600_000),
    });
  }
}
