const Joi = require("joi");

const email = Joi.string().trim().lowercase().max(191).email({ tlds: false }).required().messages({
  "string.empty": "Please enter your email address.",
  "any.required": "Please enter your email address.",
  "string.email": "Please enter a valid email address.",
  "string.max": "That email address is too long.",
});

const password = Joi.string().min(1).max(128).required().messages({
  "string.empty": "Please enter your password.",
  "any.required": "Please enter your password.",
  "string.max": "That password is too long.",
});

const timezone = Joi.string().trim().max(30).pattern(/^[A-Za-z0-9_/+:-]+$/).allow("").messages({
  "string.pattern.base": "The time zone is not valid.",
});

const challenge = Joi.string().trim().max(2000).required().messages({
  "string.empty": "Your sign-in has expired. Please start again.",
  "any.required": "Your sign-in has expired. Please start again.",
});

const code = Joi.string().trim().pattern(/^\d{6}$/).required().messages({
  "string.empty": "Please enter the 6-digit code from your email.",
  "any.required": "Please enter the 6-digit code from your email.",
  "string.pattern.base": "The code is 6 digits.",
});

/* Coming back from the SniffSpace sign-in page: its encrypted dtm_user_auth key (base64, where a
   query string may have turned '+' into a space) and the encryption service's token
   (hash('sha256', ...) = 64 hex characters). */
const chkkey = Joi.string().trim().max(512).pattern(/^[A-Za-z0-9+/= ]+$/).required().messages({
  "string.empty": "This sign-in link is not complete. Please sign in again.",
  "any.required": "This sign-in link is not complete. Please sign in again.",
  "string.max": "This sign-in link is not valid. Please sign in again.",
  "string.pattern.base": "This sign-in link is not valid. Please sign in again.",
});
const linkToken = Joi.string().trim().pattern(/^[A-Fa-f0-9]{64}$/).required().messages({
  "string.empty": "This sign-in link is not complete. Please sign in again.",
  "any.required": "This sign-in link is not complete. Please sign in again.",
  "string.pattern.base": "This sign-in link is not valid. Please sign in again.",
});

module.exports = {
  signIn: Joi.object({ email, password, timezone }),
  verifyCode: Joi.object({ challenge_id: challenge, code }),
  resendCode: Joi.object({ challenge_id: challenge }),
  authApp: Joi.object({ chkkey, token: linkToken, timezone }),
};
