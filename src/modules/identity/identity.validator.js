// The access-code requests: the signed challenge from "start" and the 6-digit code.
const Joi = require("joi");

const challenge = Joi.string().trim().max(4000).required().messages({
  "any.required": "This request has expired. Please ask for a new code.",
  "string.empty": "This request has expired. Please ask for a new code.",
  "string.max": "This request has expired. Please ask for a new code.",
});

module.exports = {
  verify: Joi.object({
    challenge_id: challenge,
    code: Joi.string()
      .trim()
      .pattern(/^[0-9]{6}$/)
      .required()
      .messages({
        "any.required": "Please enter the 6-digit code.",
        "string.empty": "Please enter the 6-digit code.",
        "string.pattern.base": "Please enter the 6-digit code.",
      }),
  }).unknown(false),
  resend: Joi.object({ challenge_id: challenge }).unknown(false),
};
