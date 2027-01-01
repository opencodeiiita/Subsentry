import { Router } from 'express';
import {
  getPreferences,
  updatePreferences,
} from '../controllers/preferences.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

router.use(requireAuth);

router.get('/', getPreferences);
router.patch('/', updatePreferences);

export default router;
