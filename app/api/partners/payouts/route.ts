import { NextRequest, NextResponse } from "next/server";
import crypto from "crypto";
import mongoose from "mongoose";
import {
  connectAdminDb,
  AdminPartnerPayout,
  AdminPartner,
  AdminNotification,
  AdminUser,
  type IAdminPartnerPayoutDoc,
} from "@/lib/db";
import {
  ADMIN_COOKIE_NAME,
  verifyAdminSessionToken,
  type AdminSessionPayload,
} from "@/lib/auth";

export const dynamic = "force-dynamic";

class PayoutHttpError extends Error {
  status: number;
  constructor(message: string, status: number) {
    super(message);
    this.status = status;
  }
}

function isDuplicateKeyError(err: unknown): boolean {
  return (
    typeof err === "object" &&
    err !== null &&
    "code" in err &&
    (err as { code?: number }).code === 11000
  );
}

function isTransactionUnsupportedError(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const code = "code" in err ? (err as { code?: number }).code : undefined;
  const msg = err instanceof Error ? err.message : "";
  return (
    code === 20 ||
    msg.includes("Transaction numbers are only allowed on a replica set")
  );
}

async function requireAdminSession(req: NextRequest): Promise<AdminSessionPayload | null> {
  const token = req.cookies.get(ADMIN_COOKIE_NAME)?.value;
  if (!token) return null;
  return verifyAdminSessionToken(token);
}

export async function GET(req: NextRequest) {
  try {
    const adminSession = await requireAdminSession(req);
    if (!adminSession) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectAdminDb();

    const { searchParams } = new URL(req.url);
    const status = searchParams.get("status") || "pending";
    const page = Math.max(1, parseInt(searchParams.get("page") || "1", 10));
    const limit = Math.min(100, Math.max(1, parseInt(searchParams.get("limit") || "20", 10)));
    const skip = (page - 1) * limit;

    const filter: Record<string, unknown> = {};
    if (status && status !== "all") {
      filter.status = status;
    }

    const [payouts, total] = await Promise.all([
      AdminPartnerPayout.find(filter)
        .sort({ requestedAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      AdminPartnerPayout.countDocuments(filter),
    ]);

    return NextResponse.json({
      payouts,
      pagination: {
        total,
        page,
        limit,
        totalPages: Math.ceil(total / limit),
      },
    });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error("Admin payouts GET error:", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function POST(req: NextRequest) {
  try {
    const adminSession = await requireAdminSession(req);
    if (!adminSession) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    await connectAdminDb();
    const body = (await req.json()) as {
      payoutId?: string;
      action?: string;
      transferReference?: string;
      txHash?: string;
      adminNotes?: string;
    };
    const { payoutId, action, transferReference, txHash, adminNotes } = body;

    if (!payoutId || (action !== "approve" && action !== "reject")) {
      return NextResponse.json(
        { error: "payoutId and valid action ('approve' | 'reject') are required" },
        { status: 400 }
      );
    }

    const existingPayout = await AdminPartnerPayout.findById(payoutId).lean();
    if (!existingPayout) {
      return NextResponse.json({ error: "Payout request not found" }, { status: 404 });
    }

    if (existingPayout.status !== "pending") {
      return NextResponse.json(
        { error: `Cannot process payout that is already ${existingPayout.status}` },
        { status: 409 }
      );
    }

    const partner = await AdminPartner.findById(existingPayout.partnerId).lean();
    if (!partner) {
      return NextResponse.json({ error: "Linked partner not found" }, { status: 404 });
    }

    const now = new Date();
    const isNgn = existingPayout.currency === "NGN";
    const isCrypto =
      existingPayout.payoutMethod === "crypto" ||
      (!isNgn && Boolean(existingPayout.cryptoDetails?.walletAddress));

    let resolvedTxHash: string | null = null;
    let resolvedTransferRef: string | null = null;

    if (action === "approve") {
      if (isCrypto) {
        const rawTx = String(txHash || transferReference || "").trim();
        if (!rawTx || !/^0x[a-fA-F0-9]{64}$/.test(rawTx)) {
          return NextResponse.json(
            {
              error:
                "Valid Electroneum transaction hash (0x... 64 hex characters) is required to approve crypto payout",
            },
            { status: 400 }
          );
        }
        resolvedTxHash = rawTx;
        resolvedTransferRef = rawTx;
      } else {
        if (!transferReference || !String(transferReference).trim()) {
          return NextResponse.json(
            { error: "Transfer reference is required to approve manual payout" },
            { status: 400 }
          );
        }
        resolvedTransferRef = String(transferReference).trim();
      }
    }

    const executeSettlement = async (
      mongoSession: mongoose.ClientSession | null
    ): Promise<IAdminPartnerPayoutDoc> => {
      const sessionOpts = mongoSession ? { session: mongoSession } : undefined;
      const setFields: Record<string, unknown> =
        action === "approve"
          ? {
              status: "paid",
              transferReference: resolvedTransferRef,
              ...(resolvedTxHash ? { txHash: resolvedTxHash } : {}),
              adminNotes: adminNotes?.trim() || null,
              processedAt: now,
              processedBy: {
                email: adminSession.email,
                name: "Mission Control Admin",
              },
            }
          : {
              status: "rejected",
              adminNotes: adminNotes?.trim() || "Rejected by administrator",
              processedAt: now,
              processedBy: {
                email: adminSession.email,
                name: "Mission Control Admin",
              },
            };

      const updatedPayout = await AdminPartnerPayout.findOneAndUpdate(
        { _id: payoutId, status: "pending" },
        { $set: setFields },
        { new: true, ...sessionOpts }
      );

      if (!updatedPayout) {
        throw new PayoutHttpError(
          "Payout request has already been processed or is no longer pending",
          409
        );
      }

      if (action === "approve") {
        const incUpdate = isNgn
          ? { "earnings.totalPaidNgn": updatedPayout.amount }
          : { "earnings.totalPaidUsd": updatedPayout.amount };

        await AdminPartner.updateOne({ _id: updatedPayout.partnerId }, { $inc: incUpdate }, sessionOpts);
      } else {
        // Restore partner unpaid balance accurately (respecting multi-currency converted amounts if present)
        const incUpdate: Record<string, number> = {};
        const hasOriginalSplit =
          typeof updatedPayout.originalUnpaidNgn === "number" ||
          typeof updatedPayout.originalUnpaidUsd === "number";

        if (hasOriginalSplit) {
          if (typeof updatedPayout.originalUnpaidNgn === "number" && updatedPayout.originalUnpaidNgn > 0) {
            incUpdate["earnings.unpaidBalanceNgn"] = updatedPayout.originalUnpaidNgn;
          }
          if (typeof updatedPayout.originalUnpaidUsd === "number" && updatedPayout.originalUnpaidUsd > 0) {
            incUpdate["earnings.unpaidBalanceUsd"] = updatedPayout.originalUnpaidUsd;
          }
        } else if (isNgn) {
          incUpdate["earnings.unpaidBalanceNgn"] = updatedPayout.amount;
        } else {
          incUpdate["earnings.unpaidBalanceUsd"] = updatedPayout.amount;
        }

        if (Object.keys(incUpdate).length > 0) {
          await AdminPartner.updateOne({ _id: updatedPayout.partnerId }, { $inc: incUpdate }, sessionOpts);
        }
      }

      return updatedPayout;
    };

    let updatedPayout: IAdminPartnerPayoutDoc | undefined;
    const mongoSession = await mongoose.startSession();
    try {
      await mongoSession.withTransaction(async () => {
        updatedPayout = await executeSettlement(mongoSession);
      });
    } catch (txErr: unknown) {
      if (isTransactionUnsupportedError(txErr)) {
        // Standalone MongoDB fallback: still guarded by atomic findOneAndUpdate({ _id, status: "pending" })
        updatedPayout = await executeSettlement(null);
      } else {
        throw txErr;
      }
    } finally {
      await mongoSession.endSession();
    }

    if (!updatedPayout) {
      return NextResponse.json({ error: "Failed to process payout request" }, { status: 500 });
    }

    if (action === "approve") {
      // Dispatch in-app notification to partner only after settlement succeeds
      try {
        let recipientAddress = (partner.userId || String(partner._id)).toLowerCase();
        if (partner.userId) {
          const userDoc = await AdminUser.findOne({
            $or: [{ _id: partner.userId }, { eoaAddress: partner.userId }],
          }).lean();
          if (userDoc?.eoaAddress) recipientAddress = userDoc.eoaAddress.toLowerCase();
          else if (userDoc?._id) recipientAddress = String(userDoc._id).toLowerCase();
        } else if (partner.email) {
          const cleanEmail = partner.email.toLowerCase().trim();
          const userDoc = await AdminUser.findOne({
            $or: [{ businessEmail: cleanEmail }, { email: cleanEmail }],
          }).lean();
          if (userDoc?.eoaAddress) recipientAddress = userDoc.eoaAddress.toLowerCase();
          else if (userDoc?._id) recipientAddress = String(userDoc._id).toLowerCase();
        }

        const tokenSymbol = updatedPayout.cryptoDetails?.token || "USDC";
        const notifTitle = isCrypto
          ? `Payout Disbursed: $${updatedPayout.amount.toLocaleString()} in ${tokenSymbol}`
          : `Payout Disbursed: ${updatedPayout.currency} ${updatedPayout.amount.toLocaleString()}`;
        const notifMessage = isCrypto
          ? `Your referral payout of $${updatedPayout.amount.toLocaleString()} in Hyperlane ${tokenSymbol} has been sent to your Electroneum wallet (Tx: ${resolvedTxHash}).`
          : `Your payout of ${updatedPayout.currency} ${updatedPayout.amount.toLocaleString()} has been approved and sent to your bank account (Ref: ${resolvedTransferRef}).`;

        await AdminNotification.create({
          _id: crypto.randomUUID(),
          ownerAddress: recipientAddress,
          registrationId: String(updatedPayout._id),
          type: "partner_payout_processed",
          title: notifTitle,
          message: notifMessage,
          url: "/partners/dashboard",
          read: false,
          createdAt: now,
        });
      } catch (notifErr) {
        console.warn("Failed to dispatch partner payout notification:", notifErr);
      }

      return NextResponse.json({
        success: true,
        message: isCrypto
          ? `Payout of $${updatedPayout.amount.toLocaleString()} in Hyperlane ${updatedPayout.cryptoDetails?.token || "USDC"} approved and marked as Paid.`
          : `Payout of ${updatedPayout.currency} ${updatedPayout.amount.toLocaleString()} approved and marked as Paid.`,
        payout: updatedPayout,
      });
    }

    return NextResponse.json({
      success: true,
      message: `Payout request rejected and balance restored to partner wallet.`,
      payout: updatedPayout,
    });
  } catch (err: unknown) {
    if (err instanceof PayoutHttpError) {
      return NextResponse.json({ error: err.message }, { status: err.status });
    }
    if (isDuplicateKeyError(err)) {
      return NextResponse.json(
        { error: "This transfer reference or transaction hash has already been used for another payout." },
        { status: 409 }
      );
    }
    const message = err instanceof Error ? err.message : "Internal server error";
    console.error("Admin payouts POST error:", err);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
