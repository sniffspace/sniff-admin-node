// Dashboard - the controller: reads the checked request, calls the helper and
// sends the answer. URLs, permissions and validation are in dashboard.routes.js.
const response = require("../../helpers/response.helper");
const helper = require("./dashboard.helper");

// GET /
const summary = async (req, res) => {
  const q = req.validQuery;
  const data = await helper.summary({ period: q.period, from: q.from, to: q.to, state: q.state, refresh: q.refresh === "1" });
  return response.success(res, "Dashboard", "dashboard", data);
};

// GET /income
const income = async (req, res) => {
  const q = req.validQuery;
  const data = await helper.income({ year: q.year, state: q.state, refresh: q.refresh === "1" });
  return response.success(res, "Income by month", "dashboard_income", data);
};

module.exports = {
  summary,
  income,
};
