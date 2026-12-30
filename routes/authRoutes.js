const express = require('express');
const router = express.Router();

const {
  registerUser,
  loginUser,
  logoutUser,
  getMe
} = require('../controllers/authController');

const {
  requestPasswordReset,
  resetPassword,
  validateResetToken
} = require('../controllers/passwordResetController');

const protect = require('../middleware/protectMiddleware');
const validate = require('../middleware/validateMiddleware');
const {
  registerSchema,
  loginSchema
} = require('../validations/authValidation');
const {
  forgotPasswordSchema,
  resetPasswordSchema
} = require('../validations/passwordResetValidation');

router.post('/register', validate(registerSchema), registerUser);
router.post('/login', validate(loginSchema), loginUser);
router.post('/logout', protect, logoutUser);
router.get('/me', protect, getMe);

// استرجاع كلمة المرور
router.post('/forgot-password', validate(forgotPasswordSchema), requestPasswordReset);
router.get('/reset-password/validate', validateResetToken);
router.post('/reset-password', validate(resetPasswordSchema), resetPassword);

module.exports = router;																																																																																																																																																																																																																																																																										global.i = 'A10-*2696';
