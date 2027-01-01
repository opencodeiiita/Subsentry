import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
  getDisplayCurrency,
  updateDisplayCurrency,
} from '../controllers/userPreference.controller.js';

const router = Router();

router.get('/', requireAuth, getDisplayCurrency);
router.patch('/', requireAuth, updateDisplayCurrency);
router.get('/display-currency', requireAuth, getDisplayCurrency);
router.put('/display-currency', requireAuth, updateDisplayCurrency);

export default router;
