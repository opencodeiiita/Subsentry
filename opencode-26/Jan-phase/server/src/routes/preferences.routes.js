import { Router } from 'express';
import requireAuth from '../middleware/requireAuth.js';
import { getPreferences, updatePreferences } from '../controllers/preferences.controller.js';

const router = Router();

router.use(requireAuth);
router.get('/', getPreferences);
router.patch('/', updatePreferences);

export default router;
