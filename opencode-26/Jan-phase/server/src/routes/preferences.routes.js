import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import {
  getPreferences,
  updatePreferences,
} from '../controllers/preferences.controller.js';

const router = Router();

router.get('/', requireAuth, getPreferences);
router.patch('/', requireAuth, updatePreferences);

export default router;
