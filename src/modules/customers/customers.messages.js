// Names for the messages a customer was sent. The old site's crons record each
// reminder in dtm_user_notification with a number; the names below come from
// reading the cron that writes each number (sniff-livewebsite-stage/cron and
// push_noti). A number not listed here still shows, as "Reminder (type N)".
const CRON_TYPES = Object.freeze({
  1: { channel: "email", name: "Complete your profile", job: "cron_profile_not_completed" },
  2: { channel: "email", name: "Profile done - add your dog", job: "cron_profile_complete_no_added_dog" },
  3: { channel: "email", name: "Profile done - add your space", job: "cron_profile_complete_no_space_added" },
  4: { channel: "email", name: "Dog added - book your first visit", job: "cron_dog_added_no_booking" },
  5: { channel: "email", name: "Finish your space listing", job: "cron_space_added_no_complete" },
  6: { channel: "email", name: "Leave a review (guest)", job: "cron_host_guest_booking_no_review" },
  7: { channel: "email", name: "Leave a review (host)", job: "cron_host_guest_booking_no_review" },
  8: { channel: "email + SMS", name: "Booking reminder - 24 hours before", job: "booking_24_hours" },
  9: { channel: "email", name: "Vaccination due - 30 days", job: "vaccination_email_before_month" },
  10: { channel: "email", name: "Vaccination due - reminder", job: "vaccination_email_before_month" },
  11: { channel: "email", name: "Vaccination due - final reminder", job: "vaccination_email_before_month" },
  13: { channel: "email", name: "Finish your space listing - second reminder", job: "cron_space_added_no_complete" },
  14: { channel: "email", name: "Unanswered message - 48 hours", job: "chat_48" },
  15: { channel: "email", name: "Profile done - add a dog or a space", job: "cron_profile_complete_no_added_dog_space" },
  16: { channel: "email", name: "Leave a review (guest) - second reminder", job: "cron_host_guest_booking_no_review" },
  17: { channel: "email", name: "Booking reminder - 3 hours before / host review reminder", job: "booking_3_hours" },
  21: { channel: "push", name: "Verify your email (first day)", job: "push_signup_emailvarify_notif" },
  22: { channel: "push", name: "Verify your email (2-7 days)", job: "push_signup_emailvarify_notif" },
  23: { channel: "push", name: "Verify your email (after 7 days)", job: "push_signup_emailvarify_notif" },
  24: { channel: "push", name: "Complete your profile (2-7 days)", job: "push_varify_profile_not_complete" },
  25: { channel: "push", name: "Complete your profile (after 7 days)", job: "push_varify_profile_not_complete" },
  26: { channel: "push", name: "Add your dog (first day)", job: "push_add_dog_reminder" },
  27: { channel: "push", name: "Add your dog (2-7 days)", job: "push_add_dog_reminder" },
  28: { channel: "push", name: "Add your dog (after 7 days)", job: "push_add_dog_reminder" },
  29: { channel: "push", name: "Add your space (first day)", job: "push_add_space_reminder" },
  30: { channel: "push", name: "Add your space (2-7 days)", job: "push_add_space_reminder" },
  31: { channel: "push", name: "Add your space (after 7 days)", job: "push_add_space_reminder" },
  32: { channel: "push", name: "Add a dog or a space (first day)", job: "push_add_both_reminder" },
  33: { channel: "push", name: "Add a dog or a space (2-7 days)", job: "push_add_both_reminder" },
  34: { channel: "push", name: "Add a dog or a space (after 7 days)", job: "push_add_both_reminder" },
  35: { channel: "push", name: "Finish your space listing", job: "push_space_added_no_complete" },
  36: { channel: "push", name: "Finish your space listing - second reminder", job: "push_space_added_no_complete" },
  37: { channel: "push", name: "Dog added - book a visit", job: "push_dog_added_no_booking" },
  38: { channel: "push", name: "Dog added - book a visit, second reminder", job: "push_dog_added_no_booking" },
  39: { channel: "push", name: "Vaccination due - 30 days", job: "push_vaccination_email_notificaiton" },
  40: { channel: "push", name: "Vaccination due - reminder", job: "push_vaccination_email_notificaiton" },
  41: { channel: "push", name: "Vaccination due - final reminder", job: "push_vaccination_email_notificaiton" },
  42: { channel: "push", name: "Vaccination due - last day", job: "push_vaccination_email_notificaiton" },
});
const CRON_TYPE_IDS = Object.freeze(Object.keys(CRON_TYPES).map(Number));

/* "space_complete_reminder_1015" -> "Space complete reminder"; random ids ("email_1792...") say nothing, so none. */
const typeLabel = (raw) => {
  const text = String(raw || "").trim();
  if (!text || /^email_\d{10,}/.test(text) || /^sms_\d{10,}/.test(text)) return "";
  const words = text.replace(/_\d+$/, "").replace(/[_-]+/g, " ").trim();
  return words ? words[0].toUpperCase() + words.slice(1) : "";
};

module.exports = { CRON_TYPES, CRON_TYPE_IDS, typeLabel };
