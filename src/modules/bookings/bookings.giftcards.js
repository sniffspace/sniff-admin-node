// Gift cards on bookings (owner, 3 Dec 2026: "Bookings list me giftcard ka bhi mention karo kisne itna kara ...
// abhi identify nhi ho para hai or verify bhi nhi ho para hai" - also show the gift card in the Bookings list, who
// paid how much; right now it can be neither identified nor checked).
//
// Each gift-card booking now names its card (masked until the access code, in lists too), who bought the card, and
// whether the card's own history agrees: dtm_gift_history holds one row per use (or a negative row when the money
// went back on the card), its description = the booking's row id (old site and app alike).
//
// Live copy of 9 Oct 2026: 73 gift-card bookings, every card found. For the 65 that record an amount, the card's
// history records exactly that amount. 8 old-site bookings (2023 to Jan 2024) record $0.00 while their card's
// history and used balance show the use - those show as "does not match", so they can be found and checked.
const { queries } = require("./bookings.queries");
const { rules: { maskCode } } = require("../gift-cards/gift-cards.helper");
const { maskName } = require("../customers/customers.edit");

const cents = (value) => Math.round(Number(value || 0) * 100);
/** Both spellings: the old site writes 'gift', the app 'giftcard'. */
const isGiftType = (b) => ["gift", "giftcard"].includes(String(b.discount_type || "").trim().toLowerCase());
const NO_GIFT_CARDS = Object.freeze({ cards: new Map(), history: new Map() });

/**
 * A coupon code as it shows before the access code (owner, 4 Dec 2026: "the coupon also gets **, like the gift
 * card"): the gift card's own mask, but never more than half of a short code - live's coupon codes are 4 to 13
 * characters, and "•••• " with the last four would show a four-letter code whole.
 *
 * @param {string} code - The coupon code kept on the booking.
 * @returns {string} "•••• " and at most the last four characters (at most half the code); "" for no code.
 */
const maskCoupon = (code) => {
  const text = String(code || "").trim();
  if (!text) return "";
  return `•••• ${text.slice(-Math.min(4, Math.floor(text.length / 2)))}`;
};

/**
 * Says who bought a gift card.
 *
 * @param {object} card - The dtm_gift_card row.
 * @param {object} booking - The booking row; its user_id is the guest.
 * @param {boolean} revealed - True once the session has entered its access code (a list too, owner 4 Dec 2026).
 * @returns {{kind: "guest"|"admin"|"account"|"no_account", id: number|null, name: string|null}} The buyer.
 */
const buyerOf = (card, booking, revealed) => {
  const account = Number(card.from_user_id || 0);
  if (String(card.transaction_id || "").startsWith("ADMIN:")) return { kind: "admin", id: null, name: null };
  if (account > 0 && account === Number(booking.user_id || 0)) return { kind: "guest", id: account, name: null };
  const first = String(card.from_first_name || "").trim();
  const last = String(card.from_last_name || "").trim();
  const name = [first, last && (revealed ? last : maskName(last))].filter(Boolean).join(" ");
  return { kind: account > 0 ? "account" : "no_account", id: account > 0 ? account : null, name: name || null };
};

/**
 * Loads the cards and the card history for the gift-card bookings among the rows: two small reads bounded by the
 * rows, and none at all when no row used a gift card.
 *
 * @param {object[]} rows - Booking rows carrying id, discount_id and discount_type.
 * @returns {Promise<{cards: Map<number, object>, history: Map<string, {used: number, restored: number}>}>} The cards
 *   by id, and the history in cents keyed "<card id>:<booking row id>".
 */
const loadGiftCards = async (rows) => {
  const gift = rows.filter((b) => isGiftType(b) && Number(b.discount_id) > 0);
  if (!gift.length) return NO_GIFT_CARDS;
  const cardIds = [...new Set(gift.map((b) => Number(b.discount_id)))];
  const bookingRows = [...new Set(gift.map((b) => String(Number(b.id))))];
  const found = await queries.giftCards(cardIds, bookingRows);
  return {
    cards: new Map(found.cards.map((c) => [Number(c.id), c])),
    history: new Map(found.history.map((h) => [`${Number(h.gift_id)}:${Number(h.booking_row)}`, { used: cents(h.used), restored: cents(h.restored) }])),
  };
};

/**
 * The discount a booking shows: its gift card, with the card's own record of the use, or its coupon.
 *
 * @param {object} b - The booking row.
 * @param {{cards: Map, history: Map}} [loaded=NO_GIFT_CARDS] - From loadGiftCards for these rows.
 * @param {boolean} [revealed=false] - After the access code, on a list or a booking's own page: the gift card code, its
 *   buyer's surname and the coupon code in full. Before it all three are masked.
 * @returns {object|null} The discount, or null when the booking had none.
 */
const discountOf = (b, loaded = NO_GIFT_CARDS, revealed = false) => {
  const amount = cents(b.discountamout);
  if (isGiftType(b)) {
    const cardId = Number(b.discount_id || 0);
    const card = cardId > 0 ? loaded.cards.get(cardId) : undefined;
    const used = cardId > 0 ? loaded.history.get(`${cardId}:${Number(b.id)}`) : undefined;
    return {
      kind: "gift",
      label: "Gift card",
      amount_cents: amount,
      card: card
        ? { id: cardId, code: revealed ? String(card.coupen_code || "") : maskCode(card.coupen_code), bought_by: buyerOf(card, b, revealed), missing: false }
        : { id: cardId || null, code: null, bought_by: null, missing: true },
      history: used ? { used_cents: used.used, restored_cents: used.restored } : null,
      /* The booking's own amount against what the card says this booking took from it (uses only; money put
         back on the card is shown beside it, not netted, so a cancelled booking still reads as it was paid). */
      matches: (used ? used.used : 0) === amount,
    };
  }
  if (amount > 0) {
    const title = String(b.discount_title || "").trim();
    return { kind: "coupon", label: Number(b.discount_rule_type) === 2 ? "Discount" : "Coupon", amount_cents: amount, title: revealed ? title : maskCoupon(title) };
  }
  return null;
};

/**
 * Who bought the card, in the words of an export cell.
 *
 * @param {object|null} discount - From discountOf.
 * @returns {string} The buyer, or "" when the booking used no gift card.
 */
const giftBuyerText = (discount) => {
  if (!discount || discount.kind !== "gift" || !discount.card || !discount.card.bought_by) return "";
  const buyer = discount.card.bought_by;
  if (buyer.kind === "guest") return "The guest";
  if (buyer.kind === "admin") return "An admin";
  return buyer.name || "Not recorded";
};

module.exports = { isGiftType, buyerOf, loadGiftCards, discountOf, giftBuyerText, maskCoupon, NO_GIFT_CARDS };
