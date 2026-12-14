import { Router } from 'express';
import { getOverview } from '../controllers/analytics.controller.js';
import requireAuth from '../middleware/requireAuth.js';

const router = Router();

// All analytics routes require a verified user (attachUser runs app-wide in app.js)
router.use(requireAuth);

router.get('/overview', getOverview);

export default router;
