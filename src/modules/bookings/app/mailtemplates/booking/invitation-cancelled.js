const { renderEmailLayout, renderParagraph } = require("../shared/emailLayout");

// Matches live's Sendmail::sendParentnotification (parent_booking_notification.html,
// called from mod_api2/model/api.php's notificationParentbooking(), fired only
// when isparent=="0" && ref_id!=0 — i.e. the INVITED FRIEND's own booking is
// cancelled directly, not as a cascade from the inviter cancelling the parent).
// Subject kept close to live's literal "Invitation booking #{id} has been
// cancelled"; body follows this codebase's friendlier prose convention.
exports.invitationCancelledTemplate = function invitationCancelledTemplate(view = {}) {
  const friendName = view.friendName || "Your friend";
  const bookingLabel = view.bookingLabel || "";

  const bodyHtml = `
    ${renderParagraph(
      `${friendName}'s invitation booking${
        bookingLabel ? ` #${bookingLabel}` : ""
      } has been cancelled.`
    )}
    ${renderParagraph("Have a pawsome day :)", { margin: "0" })}
  `;

  return renderEmailLayout({
    title: "Invitation booking cancelled",
    preheader: `${friendName}'s invitation booking has been cancelled.`,
    logoUrl: view.logoUrl,
    siteUrl: view.siteUrl,
    bodyHtml,
    footerHtml:
      '<p style="margin:24px 0 0;font-family:Arial,Helvetica,sans-serif;font-size:15px;line-height:1.5;color:#5f6673;"><strong style="color:#182033;">Tracey & Rafferty</strong></p>',
  });
};
