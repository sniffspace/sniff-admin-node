// A space's reviews, both ways round, on the shared reviews engine
// (modules/reviews): guests about this space (type 1), and this space's host
// about the guests and dogs of its bookings (types 2 and 0). Every change is
// checked to belong to this space before anything is written.
const { sequelize } = require("../../bootstrap/database");
const reviewsHelper = require("../reviews/reviews.helper");
const service = require("../reviews/reviews.manage");
const { queries } = require("../reviews/reviews.queries");

const ok = (message, type, data) => ({ status: "1", code: 200, type, message, data });
const fail = (code, type, message, data = null) => ({ status: "0", code, type, message, data });

const SIDES = Object.freeze({ space: ["space"], guests: ["guest", "dog"] });

const list = async (spaceId, q) => {
  const [found] = await sequelize.query("SELECT id, avg_rating, total_review FROM dtm_spaces WHERE id = :spaceId AND is_deleted IS NULL", { replacements: { spaceId } });
  const space = found[0];
  if (!space) return fail(404, "not_found", "That space does not exist.");
  const about = q.about || "space";
  const filters = { kind: SIDES[about], space_id: spaceId, ...(q.visibility && q.visibility !== "all" ? { status: q.visibility } : {}) };
  const paging = { page: q.page, perPage: q.per_page, limit: q.per_page, offset: (q.page - 1) * q.per_page, sort: "created", order: "desc" };
  const result = await reviewsHelper.list(filters, paging);
  /* The numbers on the two sides, for the switch. */
  const both = await queries.summary({ space_id: spaceId });
  const sides = { space: 0, guests: 0 };
  /* The counts and the rating are for the chosen side only. */
  const side = { all: 0, shown: 0, hidden: 0, sum: 0 };
  for (const g of both) {
    const which = Number(g.type) === 1 ? "space" : "guests";
    sides[which] += Number(g.n);
    if (which !== about) continue;
    side.all += Number(g.n);
    if (String(g.status) === "1") {
      side.shown += Number(g.n);
      side.sum += Number(g.total || 0);
    } else side.hidden += Number(g.n);
  }
  return ok("Reviews", "space_reviews", {
    about,
    rows: result.rows,
    total: result.total,
    page: q.page,
    per_page: q.per_page,
    total_pages: Math.max(1, Math.ceil(result.total / q.per_page)),
    summary: {
      all: side.all,
      shown: side.shown,
      hidden: side.hidden,
      rating: side.shown ? Number((side.sum / side.shown).toFixed(1)) : null,
      sides,
      stored_rating: Number(space.total_review || 0) > 0 ? Number(space.avg_rating) : null,
      stored_reviews: Number(space.total_review || 0),
    },
    notice: result.notice,
  });
};

const setVisible = (spaceId, reviewId, body, actor) => service.setVisible(reviewId, body, actor, spaceId);
const editReview = (spaceId, reviewId, body, actor) => service.editReview(reviewId, body, actor, spaceId);
const deleteReview = (spaceId, reviewId, body, actor) => service.deleteReview(reviewId, body, actor, spaceId);
const recalculate = (spaceId) => service.recalculate(1, spaceId);

module.exports = { list, setVisible, editReview, deleteReview, recalculate };
