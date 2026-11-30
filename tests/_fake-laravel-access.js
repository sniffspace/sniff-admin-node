// A fake of the encryption service's access-code routes, for route tests that walk "Show real
// details" end to end: getUserData without a valid token "emails" a 6-digit code (kept in
// `codes`), checkAccessCode turns it into a token, reSendProfileAccess sends another - the way
// sniff-laravel-encryption UserController.php answers. The kill-switch is opened only while it
// is installed, and only because the client IS this fake: nothing can leave the test.
const laravel = require("../src/services/laravel.service");
const guard = require("../src/services/send-guard.service");

const install = () => {
  const saved = { post: laravel.client.postForm, blocked: guard.isBlocked };
  const codes = []; // { to, code } - what Laravel would have emailed
  const otps = new Map(); // otpId -> { userid, code, until }
  const tokens = new Map(); // token -> { userid, until }
  let next = 700;
  const reply = (body) => ({ ok: true, httpStatus: 200, body });
  const sendCode = (userid) => {
    const id = String((next += 1));
    const code = String(200000 + Number(id));
    otps.set(id, { userid: String(userid), code, until: Date.now() + 90 * 1000 });
    codes.push({ to: `user ${userid}`, code });
    return id;
  };

  laravel.client.postForm = async (path, f) => {
    if (path === "/api/getUserData") {
      const t = tokens.get(String(f.token));
      if (t && t.userid === String(f.userid) && t.until >= Date.now()) {
        t.until = Date.now() + 30 * 60 * 1000;
        return reply({ status: "1", message: "success", verified: "1", otpId: "", data: { lastname: "", email: "", mobile: "", gender: "" } });
      }
      return reply({ status: "1", message: "Profile not verified", verified: "0", otpId: Number(sendCode(f.userid)), data: { lastname: "", email: "", mobile: "", gender: "" } });
    }
    if (path === "/api/checkAccessCode") {
      const o = otps.get(String(f.otpid));
      if (!o || o.code !== String(f.code)) return reply({ result: "error", code: "0", reqMsg: "Otp not found." });
      if (Date.now() > o.until) return reply({ result: "error", code: "2", reqMsg: "Otp has been expired." });
      const token = `FAKE-TOKEN-${tokens.size + 1}`;
      tokens.set(token, { userid: String(f.userid), until: Date.now() + 30 * 60 * 1000 });
      return reply({ result: "success", code: "1", token, reqMsg: "Profile verified", data: {} });
    }
    if (path === "/api/reSendProfileAccess") {
      const o = otps.get(String(f.accessotpId));
      if (!o) return reply({ status: "3", message: "Not found", otpId: "" });
      if (Date.now() > o.until) return reply({ status: "0", message: "expire", otpId: "" });
      return reply({ status: "1", message: "success", otpId: Number(sendCode(f.userid)) });
    }
    return { ok: false, reason: "network" };
  };
  guard.isBlocked = () => false;

  return {
    codes,
    restore: () => {
      laravel.client.postForm = saved.post;
      guard.isBlocked = saved.blocked;
    },
  };
};

module.exports = { install };
