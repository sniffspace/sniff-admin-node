// The kill-switch in front of every email / SMS / push this service could send.
// Owner rule: nothing may reach a real person while new code is tested against
// live data. A test run is ALWAYS blocked, whatever the environment says.
//
// Exported as an object so tests can observe it; the decision itself is one
// function so there is exactly one place to read.
const guard = {
  isBlocked() {
    if (process.env.NODE_ENV === "test") return true;
    return String(process.env.SNIFFSPACE_BLOCK_ALL_SENDS ?? "1") === "1";
  },
};

module.exports = guard;
