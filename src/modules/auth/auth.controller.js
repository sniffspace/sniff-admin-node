const response = require("../../helpers/response.helper");
const helper = require("./auth.helper");

const answer = (res, result) =>
  result.status === "1"
    ? response.success(res, result.message, result.type, result.data)
    : response.error(res, result.message, result.code, result.type, result.data);

exports.signIn = async (req, res) => answer(res, await helper.signIn(req.validBody, req));
exports.verifyCode = async (req, res) => answer(res, await helper.verifyCode(req.validBody, req));
exports.resendCode = async (req, res) => answer(res, await helper.resendCode(req.validBody, req));
exports.signOut = async (req, res) => answer(res, await helper.signOut(req));
exports.authApp = async (req, res) => answer(res, await helper.signInWithAuthApp(req.validBody, req));
exports.me = async (req, res) => response.success(res, "Signed in.", "session", req.admin);
