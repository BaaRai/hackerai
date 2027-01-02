import { describe, expect, it, jest } from "@jest/globals";
import type Stripe from "stripe";
import {
  createAutoReloadInvoice,
  extractInvoicePaymentIntentId,
  retireAutoReloadInvoice,
} from "../stripe-auto-reload";

describe("stripe-auto-reload Stripe v22 Invoice Payments", () => {
  it("extracts the paid PaymentIntent ID from invoice.payments before legacy payment_intent", () => {
    const invoice = {
      id: "in_v22",
      status: "paid",
      payments: {
        data: [
          {
            id: "inpay_open",
            status: "open",
            is_default: true,
            payment: {
              type: "payment_intent",
              payment_intent: "pi_old_open",
            },
          },
          {
            id: "inpay_paid",
            status: "paid",
            is_default: false,
            payment: {
              type: "payment_intent",
              payment_intent: { id: "pi_paid_v22" },
            },
          },
        ],
      },
    } as unknown as Stripe.Invoice;

    expect(extractInvoicePaymentIntentId(invoice)).toBe("pi_paid_v22");
  });

  it("falls back to legacy invoice.payment_intent when payments is absent", () => {
    const legacy = {
      id: "in_legacy",
      status: "paid",
      payment_intent: "pi_legacy",
    } as unknown as Stripe.Invoice;

    expect(extractInvoicePaymentIntentId(legacy)).toBe("pi_legacy");
  });

  it("expands payments across createAutoReloadInvoice and returns the v22 PaymentIntent ID", async () => {
    const stripe = {
      invoices: {
        create: jest.fn<any>().mockResolvedValue({
          id: "in_new",
          status: "draft",
        }),
        retrieve: jest.fn<any>(),
        finalizeInvoice: jest.fn<any>().mockResolvedValue({
          id: "in_new",
          status: "open",
        }),
        pay: jest.fn<any>().mockResolvedValue({
          id: "in_new",
          status: "paid",
          payments: {
            data: [
              {
                id: "inpay_1",
                status: "paid",
                is_default: true,
                payment: {
                  type: "payment_intent",
                  payment_intent: "pi_v22_paid",
                },
              },
            ],
          },
        }),
        voidInvoice: jest.fn<any>(),
      },
      invoiceItems: {
        create: jest.fn<any>().mockResolvedValue({ id: "ii_1" }),
      },
    } as unknown as Stripe;

    const result = await createAutoReloadInvoice(stripe, {
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      amountCents: 1500,
      operationId: "op_1",
      existingInvoiceId: undefined,
      metadata: { operationId: "op_1" },
      description: "Auto-reload",
      recordInvoice: jest.fn<any>().mockResolvedValue(undefined),
    });

    expect(result).toEqual({
      success: true,
      invoiceId: "in_new",
      paymentIntentId: "pi_v22_paid",
    });
    expect(stripe.invoices.finalizeInvoice).toHaveBeenCalledWith(
      "in_new",
      { expand: ["payments"] },
      { idempotencyKey: "op_1:finalize" },
    );
    expect(stripe.invoices.pay).toHaveBeenCalledWith(
      "in_new",
      { payment_method: "pm_1", expand: ["payments"] },
      { idempotencyKey: "op_1:pay" },
    );
  });

  it("expands payments when resuming an existing invoice that is already paid", async () => {
    const stripe = {
      invoices: {
        retrieve: jest.fn<any>().mockResolvedValue({
          id: "in_existing",
          status: "paid",
          payments: {
            data: [
              {
                id: "inpay_existing",
                status: "paid",
                is_default: true,
                payment: {
                  type: "payment_intent",
                  payment_intent: "pi_existing_v22",
                },
              },
            ],
          },
        }),
      },
    } as unknown as Stripe;

    const result = await createAutoReloadInvoice(stripe, {
      customerId: "cus_1",
      paymentMethodId: "pm_1",
      amountCents: 1500,
      operationId: "op_2",
      existingInvoiceId: "in_existing",
      metadata: { operationId: "op_2" },
      description: "Auto-reload",
      recordInvoice: jest.fn<any>(),
    });

    expect(stripe.invoices.retrieve).toHaveBeenCalledWith("in_existing", {
      expand: ["payments"],
    });
    expect(result).toEqual({
      success: true,
      invoiceId: "in_existing",
      paymentIntentId: "pi_existing_v22",
    });
  });

  it("expands payments in retireAutoReloadInvoice on void and recovery retrieve", async () => {
    const paidRecovery = {
      id: "in_stale",
      status: "paid",
      payments: {
        data: [
          {
            id: "inpay_recovered",
            status: "paid",
            is_default: true,
            payment: {
              type: "payment_intent",
              payment_intent: "pi_recovered_v22",
            },
          },
        ],
      },
    } as unknown as Stripe.Invoice;
    const stripe = {
      invoices: {
        voidInvoice: jest
          .fn<any>()
          .mockRejectedValueOnce(new Error("already paid")),
        retrieve: jest.fn<any>().mockResolvedValueOnce(paidRecovery),
      },
    } as unknown as Stripe;

    const result = await retireAutoReloadInvoice(
      stripe,
      { id: "in_stale", status: "open" } as Stripe.Invoice,
      "op_retire",
    );

    expect(stripe.invoices.voidInvoice).toHaveBeenCalledWith(
      "in_stale",
      { expand: ["payments"] },
      { idempotencyKey: "op_retire:void-stale" },
    );
    expect(stripe.invoices.retrieve).toHaveBeenCalledWith("in_stale", {
      expand: ["payments"],
    });
    expect(result).toEqual({ status: "paid", invoice: paidRecovery });
    expect(
      result.status === "paid"
        ? extractInvoicePaymentIntentId(result.invoice)
        : undefined,
    ).toBe("pi_recovered_v22");
  });
});
