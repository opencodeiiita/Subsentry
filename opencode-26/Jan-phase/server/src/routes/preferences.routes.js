import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
  getDisplayCurrency,
  updateDisplayCurrency,
} from '../controllers/preferences.controller.js';

const router = Router();

router.get('/', requireAuth, getDisplayCurrency);
router.patch('/', requireAuth, updateDisplayCurrency);

export default router;
