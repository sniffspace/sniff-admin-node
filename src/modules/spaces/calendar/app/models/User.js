// Stand-in for sniff-node src/models/User (the calendar asks for the host's name for its log line).
const { sequelize } = require("../bootstrap/database");

module.exports = {
  async findByPk(id) {
    const [[row]] = await sequelize.query("SELECT id, firstname AS first_name, lastname AS last_name FROM dtm_user WHERE id = :id", { replacements: { id } });
    return row || null;
  },
};
