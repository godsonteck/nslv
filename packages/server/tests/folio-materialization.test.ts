import { describe, expect, it, vi } from 'vitest';

vi.mock('../src/config', () => ({
  prisma: {
    folioItem: { aggregate: vi.fn() },
    folio: { findUnique: vi.fn(), update: vi.fn() },
    auditLog: { create: vi.fn() },
    user: { findMany: vi.fn().mockResolvedValue([]) },
    notification: { createMany: vi.fn().mockResolvedValue({ count: 0 }) },
    $transaction: vi.fn(),
  },
}));
vi.mock('../src/services/audit.service', () => ({ AuditService: { logInTransaction: vi.fn() } }));

import { FolioService } from '../src/services/folios.service';

const makeTx = (payments: any[], creditedItems: any[] = [], ledgerSum = 0) => ({
  payment: {
    findMany: vi.fn().mockResolvedValue(payments),
    update: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'payment', ...data })),
  },
  folioItem: {
    findMany: vi.fn().mockResolvedValue(creditedItems),
    create: vi.fn().mockImplementation(({ data }) => Promise.resolve({ id: 'item-1', ...data })),
    aggregate: vi.fn().mockResolvedValue({ _sum: { amount: ledgerSum } }),
  },
  folio: { update: vi.fn().mockResolvedValue({}) },
});

const params = { reservationId: 'res-1', folioId: 'folio-1', postedBy: 'user-1' };

describe('FolioService.materializeUncreditedReservationPayments', () => {
  it('credits an uncredited pre-arrival deposit onto the folio', async () => {
    const tx = makeTx(
      [{ id: 'pay-1', type: 'DEPOSIT', amount: 510, method: 'MOBILE_MONEY', reference: 'REF1', folioId: null, originalPayment: null }],
      [],
      340, // ledger after crediting: 850 accommodation - 510 deposit
    );

    const received = await FolioService.materializeUncreditedReservationPayments(tx as any, params);

    expect(received).toBe(510);
    expect(tx.folioItem.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        folioId: 'folio-1', type: 'DEPOSIT', amount: expect.objectContaining({}),
        referenceId: 'pay-1', referenceType: 'PAYMENT', postedBy: 'user-1',
      }),
    });
    const created = (tx.folioItem.create.mock.calls[0][0] as any).data;
    expect(Number(created.amount)).toBe(-510);
    expect(tx.payment.update).toHaveBeenCalledWith({ where: { id: 'pay-1' }, data: { folioId: 'folio-1' } });
    expect(tx.folio.update).toHaveBeenCalledWith({
      where: { id: 'folio-1' },
      data: { balance: expect.objectContaining({ toFixed: expect.any(Function) }) },
    });
    expect(Number((tx.folio.update.mock.calls[0][0] as any).data.balance)).toBe(340);
  });

  it('is idempotent: a payment already referenced by a folio item is skipped', async () => {
    const tx = makeTx(
      [{ id: 'pay-1', type: 'DEPOSIT', amount: 510, method: 'CASH', reference: null, folioId: 'folio-1', originalPayment: null }],
      [{ referenceId: 'pay-1' }],
    );

    const received = await FolioService.materializeUncreditedReservationPayments(tx as any, params);

    expect(received).toBe(0);
    expect(tx.folioItem.create).not.toHaveBeenCalled();
    expect(tx.folio.update).not.toHaveBeenCalled();
  });

  it('never double-credits a payment already credited to another folio', async () => {
    const tx = makeTx(
      [{ id: 'pay-9', type: 'DEPOSIT', amount: 510, method: 'CASH', reference: null, folioId: 'folio-other', originalPayment: null }],
      [],
    );

    const received = await FolioService.materializeUncreditedReservationPayments(tx as any, params);

    expect(received).toBe(0);
    expect(tx.folioItem.create).not.toHaveBeenCalled();
  });

  it('credits a PAYMENT-type prepayment that never reached the folio', async () => {
    const tx = makeTx(
      [{ id: 'pay-2', type: 'PAYMENT', amount: 850, method: 'CARD', reference: null, folioId: null, originalPayment: null }],
      [],
      0,
    );

    const received = await FolioService.materializeUncreditedReservationPayments(tx as any, params);

    expect(received).toBe(850);
    const created = (tx.folioItem.create.mock.calls[0][0] as any).data;
    expect(created.type).toBe('PAYMENT');
    expect(Number(created.amount)).toBe(-850);
  });

  it('materializes a deposit refund as a positive REFUND item', async () => {
    const tx = makeTx(
      [{ id: 'pay-3', type: 'REFUND', amount: 200, method: 'CASH', reference: null, folioId: null, originalPayment: { type: 'DEPOSIT' } }],
      [],
      200,
    );

    const received = await FolioService.materializeUncreditedReservationPayments(tx as any, params);

    expect(received).toBe(-200);
    const created = (tx.folioItem.create.mock.calls[0][0] as any).data;
    expect(created.type).toBe('REFUND');
    expect(created.referenceType).toBe('REFUND');
    expect(Number(created.amount)).toBe(200);
  });
});
