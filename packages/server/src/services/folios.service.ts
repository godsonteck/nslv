// ============================================
// NS LUXURY VILLA — Folio Service
// Central Folio charges, items, and balance calculation
// ============================================

import { prisma } from '../config';
import { Prisma, FolioItemType, Department } from '@prisma/client';
import { AuditService } from './audit.service';
import { AppError } from '../middleware/error';

export const FOLIO_CHARGE_TYPES = ['ACCOMMODATION', 'RESTAURANT', 'BAR', 'POOL', 'SERVICE', 'DISCOUNT', 'TAX'] as const;

export interface AddFolioChargeDTO {
  folioId: string;
  type: FolioItemType | string; // ACCOMMODATION | RESTAURANT | BAR | POOL | SERVICE | DISCOUNT | TAX
  description: string;
  amount: number;
  quantity?: number;
  unitPrice: number;
  department: Department | string;
  referenceId?: string;
  referenceType?: string;
  postedBy: string;
}

export class FolioService {
  /** Derive the balance from posted, non-voided ledger items; never trust the cache alone. */
  static async calculateFolioBalance(folioId: string): Promise<Prisma.Decimal> {
    const result = await prisma.folioItem.aggregate({
      where: { folioId, voidedAt: null },
      _sum: { amount: true },
    });
    return new Prisma.Decimal(result._sum.amount || 0);
  }

  /**
   * Credit every completed payment recorded against a reservation that is not
   * yet on its folio (deposits collected at booking time, prepayments recorded
   * before a folio existed, or rows whose folio item was never written).
   *
   * Idempotent and safe to call repeatedly: a payment counts as credited once
   * a non-voided folio item references it on this folio, and payments already
   * credited to a *different* folio (e.g. moved by group reallocation) are
   * never credited twice. Returns the net amount materialized (money received
   * positive, refunds negative) during this call. The folio's cached balance
   * is re-derived from the ledger afterwards.
   */
  static async materializeUncreditedReservationPayments(
    tx: Prisma.TransactionClient,
    params: { reservationId: string; folioId: string; postedBy: string },
  ): Promise<number> {
    const { reservationId, folioId, postedBy } = params;
    const payments = (await tx.payment?.findMany?.({
      where: {
        reservationId,
        status: 'COMPLETED',
        voidedAt: null,
        OR: [
          { type: { in: ['DEPOSIT', 'PAYMENT'] } },
          { type: 'REFUND', originalPayment: { type: { in: ['DEPOSIT', 'PAYMENT'] } } },
        ],
      },
      select: {
        id: true, type: true, amount: true, method: true, reference: true, folioId: true,
        originalPayment: { select: { type: true } },
      },
      orderBy: { processedAt: 'asc' },
    })) || [];
    if (!payments.length) return 0;

    const creditedItems = (await tx.folioItem?.findMany?.({
      where: {
        folioId, voidedAt: null,
        referenceId: { in: payments.map((p) => p.id) },
        referenceType: { in: ['PAYMENT', 'REFUND'] },
      },
      select: { referenceId: true },
    })) || [];
    const creditedIds = new Set(creditedItems.map((item) => item.referenceId).filter(Boolean) as string[]);

    let netReceived = 0;
    let materialized = 0;
    for (const payment of payments) {
      if (creditedIds.has(payment.id)) continue;
      // Credited to another folio already (e.g. group reallocation moved it):
      // never double-credit the money onto this folio.
      if (payment.folioId && payment.folioId !== folioId) continue;

      const amount = new Prisma.Decimal(payment.amount);
      const isRefund = payment.type === 'REFUND';
      const signedAmount = isRefund ? amount : amount.negated();
      const refSuffix = payment.reference ? ` · ${payment.reference}` : '';
      await tx.folioItem.create({
        data: {
          folioId,
          type: isRefund ? 'REFUND' : payment.type === 'PAYMENT' ? 'PAYMENT' : 'DEPOSIT',
          description: isRefund
            ? `${payment.originalPayment?.type === 'DEPOSIT' ? 'Deposit refunded' : 'Payment refunded'} (${payment.method}${refSuffix})`
            : payment.type === 'PAYMENT'
              ? `Payment received (${payment.method}${refSuffix})`
              : `Deposit collected (${payment.method}${refSuffix})`,
          amount: signedAmount, quantity: 1, unitPrice: signedAmount,
          department: 'FRONT_DESK',
          referenceId: payment.id,
          referenceType: isRefund ? 'REFUND' : 'PAYMENT',
          postedBy,
        },
      });
      if (payment.folioId !== folioId) {
        await tx.payment.update({ where: { id: payment.id }, data: { folioId } });
      }
      netReceived += isRefund ? -amount.toNumber() : amount.toNumber();
      materialized += 1;
    }

    if (materialized > 0) {
      const ledger = await tx.folioItem.aggregate({
        where: { folioId, voidedAt: null }, _sum: { amount: true },
      });
      await tx.folio.update({
        where: { id: folioId },
        data: { balance: new Prisma.Decimal(ledger._sum.amount || 0) },
      });
    }
    return netReceived;
  }

  /** Detect cache drift without rewriting any historical transaction. */
  static async reconcileFolio(folioId: string) {
    const folio = await prisma.folio.findUnique({ where: { id: folioId } });
    if (!folio) throw new AppError('Folio not found.', 404, 'FOLIO_NOT_FOUND');
    const calculatedBalance = await this.calculateFolioBalance(folioId);
    const storedBalance = new Prisma.Decimal(folio.balance);
    return {
      folioId,
      storedBalance: storedBalance.toFixed(2),
      calculatedBalance: calculatedBalance.toFixed(2),
      difference: calculatedBalance.minus(storedBalance).toFixed(2),
      isReconciled: calculatedBalance.equals(storedBalance),
    };
  }

  /** Get Folio by ID or reservationId */
  static async getFolio(idOrReservationId: string) {
    const folio = await prisma.folio.findFirst({
      where: {
        OR: [{ id: idOrReservationId }, { reservationId: idOrReservationId }],
      },
      include: {
        guest: true,
        reservation: {
          include: { room: { include: { roomType: true } } },
        },
        items: {
          orderBy: { postedAt: 'desc' },
        },
        payments: {
          orderBy: { processedAt: 'desc' },
        },
      },
    });

    return folio;
  }

  /** Post charge to folio */
  static async addCharge(data: AddFolioChargeDTO) {
    if (!FOLIO_CHARGE_TYPES.includes(data.type as (typeof FOLIO_CHARGE_TYPES)[number])) {
      throw new Error(`Invalid charge type "${data.type}". Allowed: ${FOLIO_CHARGE_TYPES.join(', ')}.`);
    }
    if (!data.description || String(data.description).trim().length === 0) {
      throw new Error('Charge description is required.');
    }
    if (String(data.description).length > 500) {
      throw new Error('Charge description is too long (max 500 characters).');
    }
    const amount = Number(data.amount);
    const unitPrice = Number(data.unitPrice ?? 0);
    const quantity = Number(data.quantity ?? 1);
    if (!Number.isFinite(amount) || (data.type === 'DISCOUNT' ? amount >= 0 : amount <= 0)) {
      throw new Error(data.type === 'DISCOUNT' ? 'A discount must reduce the folio balance.' : 'Charge amount must be a positive number.');
    }
    if (!Number.isFinite(unitPrice) || unitPrice < 0) {
      throw new Error('Unit price cannot be negative.');
    }
    if (!Number.isFinite(quantity) || quantity <= 0) {
      throw new Error('Quantity must be at least 1.');
    }

    return prisma.$transaction(async (tx) => {
      const folio = await tx.folio.findUnique({ where: { id: data.folioId } });
      if (!folio) throw new Error('Folio not found');
      if (folio.status === 'CLOSED') throw new Error('Cannot add charge to a closed folio.');

      const decimalAmount = new Prisma.Decimal(amount);
      const decimalUnitPrice = new Prisma.Decimal(unitPrice);
      const item = await tx.folioItem.create({
        data: {
          folioId: data.folioId,
          type: data.type as FolioItemType,
          description: data.description,
          amount: decimalAmount,
          quantity: data.quantity || 1,
          unitPrice: decimalUnitPrice,
          department: data.department as Department,
          referenceId: data.referenceId,
          referenceType: data.referenceType,
          postedBy: data.postedBy,
        },
      });

      await tx.folio.update({
        where: { id: data.folioId },
        data: { balance: { increment: decimalAmount } },
      });
      await AuditService.logInTransaction(tx, {
        userId: data.postedBy,
        action: 'folio.charge_posted',
        resource: 'folio_item',
        resourceId: item.id,
        afterData: { folioId: data.folioId, type: data.type, amount: decimalAmount.toString(), department: data.department },
      });

      return item;
    });
  }

  /** Void folio charge */
  static async voidCharge(itemId: string, voidedBy: string, voidReason: string) {
    return prisma.$transaction(async (tx) => {
      const item = await tx.folioItem.findUnique({ where: { id: itemId } });
      if (!item) throw new Error('Folio item not found');
      if (item.voidedAt) throw new Error('Item is already voided');

      const folio = await tx.folio.findUnique({ where: { id: item.folioId } });
      if (!folio) throw new AppError('Folio not found.', 404, 'FOLIO_NOT_FOUND');
      if (folio.status !== 'OPEN') throw new AppError('Cannot void an item on a closed folio.', 409, 'CLOSED_FOLIO');

      const updatedItem = await tx.folioItem.update({
        where: { id: itemId },
        data: {
          voidedAt: new Date(),
          voidedBy,
          voidReason,
        },
      });

      await tx.folio.update({
        where: { id: item.folioId },
        data: { balance: { decrement: item.amount } },
      });
      await AuditService.logInTransaction(tx, {
        userId: voidedBy,
        action: 'folio.charge_voided',
        resource: 'folio_item',
        resourceId: item.id,
        beforeData: { folioId: item.folioId, amount: item.amount.toString(), type: item.type },
        afterData: { voidReason },
      });

      return updatedItem;
    });
  }
}
