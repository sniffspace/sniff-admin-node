// The email a host gets when their month is marked as paid: the app's own payout
// email (app/mailtemplates/finance/payout.js, a byte copy pinned to sniff-node by
// test) - live's words "Your payment of $X ... has been transferred". Owner,
// 2026-10-25: send it, behind the kill-switch. Only a host whose rows really
// changed and who was paid more than $0 gets it (the caller decides); a send that
// fails never fails the payment, which is already saved.
const guard = require("../../services/send-guard.service");
const laravel = require("../../services/laravel.service");
const { hostPayoutTemplate } = require("./app/mailtemplates/finance/payout");

const SUBJECT = "Your Sniffspace payout is on its way"; // the app's subject (payoutMail.service)

/**
 * @param {{hostId: number, firstname: string, amountCents: number, invoiceUrl?: string}} p
 * @returns {Promise<{sent: boolean, blocked?: boolean, reason?: string}>}
 */
const sendPayoutEmail = async ({ hostId, firstname, amountCents, invoiceUrl = "" }) => {
  if (guard.isBlocked()) {
    console.warn(`[send blocked] payout email to host ${hostId} was not sent (SNIFFSPACE_BLOCK_ALL_SENDS)`);
    return { sent: false, blocked: true };
  }
  try {
    /* By user id, as myAdmin sends: the encryption service finds the host's real address itself. */
    const html = hostPayoutTemplate({ hostFirstName: String(firstname || "").trim(), amount: (amountCents / 100).toFixed(2), invoiceUrl });
    const result = await laravel.sendEmail({ userId: Number(hostId), subject: SUBJECT, html });
    return result.sent ? { sent: true } : { sent: false, reason: result.reason || "not_sent" };
  } catch (error) {
    console.error("[finance] payout email failed:", error.message);
    return { sent: false, reason: "error" };
  }
};

module.exports = { sendPayoutEmail, SUBJECT };
